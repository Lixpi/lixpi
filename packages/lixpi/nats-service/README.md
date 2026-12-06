# Lixpi NATS Service

TypeScript dependency declarations are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before reinstalling dependencies.

Shared NATS client implementations for Lixpi services. The TypeScript package is used by the live app; the Python package is preserved for legacy tooling and future internal-service splits.

Returning `false` from `onAuthError` (`on_auth_error` in Python) permanently closes that client instance and stops reconnect attempts. A failed token refresh discards the previous credential. Browser applications use `onAccessDenied` (`on_access_denied`) to clear protected state when an API reply contains `ACCOUNT_ADMISSION_DENIED`; installing that callback also closes the denied connection. Network failures still use ordinary reconnect behavior.

An established connection's `user authentication expired` event renews the broker lease through the normal token provider. The TypeScript client keeps its current credential while renewal is pending, then replaces it on success or clears it on failure. The provider can reuse a valid OAuth token. The broker checks admission again on reconnect and an explicit rejection invokes `onAuthError`. The expected disconnect and first reconnect attempt log at info level. Failed renewal, additional reconnect attempts, and unexpected disconnects keep their warning or error logs.

Provides a unified API for NATS messaging with support for:
- Connection management with automatic reconnection
- Publish/subscribe patterns
- Request/reply patterns
- Queue groups for load balancing
- JetStream stream administration, publish expectations, direct message reads, and subject purges
- JetStream Object Store for file/blob storage
- Optional self-issued JWT authentication via NKeys

## Maintenance Rules

1. **Structure Alignment**: Both implementations follow the same structure:
   - Same class/method organization
   - Same configuration options
   - Same error handling patterns
   - Same connection retry behavior
   - Same middleware support

2. **Method Signatures**: Keep method signatures as similar as possible:
   ```typescript
   // TypeScript
   subscribe(subject: string, handler: MessageHandler, options: SubscriptionOptions, payloadType: 'json' | 'buffer')
   ```
   ```python
   # Python
   async def subscribe(subject: str, handler: Callable, options: Dict[str, str], payload_type: str)
   ```

3. **Behavior Parity**: Both versions must:
   - Handle connection failures the same way: the first connect retries on a bounded budget and then fails loudly, every later failure retries forever without crashing
   - Use identical timeout defaults (`initialConnectTimeout = 2s`, `request timeout = 3s`)
   - Apply the same authentication priority (NKey JWT → Token → User/Pass)
   - Log messages in the same format

4. **When Making Changes**:
   - Update both TypeScript and Python versions when changing shared behavior
   - Test both implementations when the change touches both packages
   - Keep comments and documentation in sync
   - Match error messages across both versions when practical
   - Do not change one version and leave the other silently stale

5. **Known Acceptable Differences**:
   - **Async/Sync**: Python NATS is fully async, TypeScript allows sync methods for publish/subscribe
   - **Naming**: Python uses `snake_case`, TypeScript uses `camelCase`
   - **Status Monitoring**: TypeScript has status iterator, Python uses callbacks (inherent library difference)
   - **TLS Config**: Python has explicit `tls_ca_cert` parameter (platform difference)
   - **Type System**: Python uses type hints, TypeScript uses native types

6. **Validation Checklist** (use this when making changes):
   ```
   [ ] Updated TypeScript version (ts/nats-service.ts)
   [ ] Updated Python version (python/nats_service.py)
   [ ] Connection retry works identically in both
   [ ] Authentication flow matches
   [ ] Error messages are consistent
   [ ] Timeout values are the same
   [ ] Both versions tested in their respective services
   [ ] README updated if API changed
   ```

### TypeScript is the Source of Truth

When in doubt about behavior or implementation details, **refer to the TypeScript version** (`ts/nats-service.ts`) as the authoritative source. The Python version should mirror its behavior as closely as Python idioms allow.

---

## Structure

```
packages/lixpi/nats-service/
├── ts/                      # TypeScript package
│   ├── nats-service.ts      # Main implementation
│   └── package.json
├── python/                  # Python package
│   ├── __init__.py
│   ├── nats_service.py      # Main implementation
│   └── pyproject.toml
└── README.md
```

## Usage

### TypeScript

```typescript
import NatsService, { generateSelfIssuedJWT } from '@lixpi/nats-service'
import type { NatsServiceConfig } from '@lixpi/nats-service'

// Basic authentication with token
const config: NatsServiceConfig = {
    servers: ['nats://localhost:4222'],
    name: 'my-service',
    token: 'your-token'
}

// Or with self-issued JWT (for services that require it)
const configWithJWT: NatsServiceConfig = {
    servers: ['nats://nats.example.com:4222'],
    name: 'llm-workers',
    nkeySeed: process.env.NATS_NKEY_SEED,
    userId: 'svc:llm-workers'
}

// Initialize and connect
const natsService = await NatsService.init(config)

// Publish
natsService.publish('subject.name', { message: 'hello' })

// Subscribe
await natsService.subscribe(
    'subject.name',
    async (data, msg) => {
        console.log('Received:', data)
    },
    { queue: 'workers' }  // Optional queue group
)

// Request/reply
const response = await natsService.request('subject.name', { query: 'data' })

// Aborting the signal rejects at once and discards the late reply. The
// responder still receives the request.
const controller = new AbortController()
const pending = natsService.request('subject.name', { query: 'data' }, 3000, controller.signal)
controller.abort()

// Reply handler
await natsService.reply(
    'subject.name',
    async (data, msg) => {
        return { result: 'processed' }
    },
    { queue: 'workers' }
)

// Disconnect
await natsService.disconnect()
```

A reply subscription handles its requests concurrently, as a queue group spread over several instances would, up to `maxConcurrentReplies` at once (64 by default). Handlers must not rely on the order requests arrive in. Plain subscriptions still handle messages one at a time, in order. A reply that takes `slowReplyMs` or longer (250 ms by default) from arrival to response is logged with its subject, its wait before the handler started and the handler time.

Thrown request/reply handler failures are transported as `{ error: message }` for JSON payloads and as the message string for buffer payloads. Callers must treat an `error` response as a failed operation; the reply layer never serializes a native `Error` object directly.

`inboxPrefix` (`inbox_prefix` in Python) configures the underlying connection's request/reply namespace. Browser callers pass `getNatsUserInboxPrefix(session.userId)` from `@lixpi/constants`, which produces `_INBOX.<hex-encoded-user-id>`. The auth callout grants only this user's inbox subtree. Service reply permissions are configured separately.

`onReconnect(listener)` (`on_reconnect` in Python) returns a function that removes the listener. Listeners run after configured subscriptions are initialized on a recovered connection, including replacement of a closed connection. Dynamic subscriptions must be rebound by their owner when the underlying connection is replaced.

The client can give up on a connection, for example after the broker rejects two reconnect attempts in a row while its JetStream cluster is still electing a leader after a restart. The TypeScript service then opens a new connection with backoff. It watches each connection's `closed()` promise rather than the `close` status event, because the client can stop the status stream before a busy listener sees that event. While the connection is closed, `processJetStreamMessages` and `consumeJetStreamMessages` wait up to 30 seconds for it to return before failing, so work loops that poll JetStream report a closed connection about once every 30 seconds instead of failing every poll. A graceful `disconnect()` or `drain()` releases those waits immediately. Module pages use this hook to rebind their subscriptions and refetch authoritative state; they remove the listener during teardown. Python listeners may be asynchronous.

The embedded Go broker uses `nats.go` and an in-process connection for callout dispatch. This TypeScript lifecycle serves application clients; application JWT middleware is separate from connection admission.

An application may provide `requestScope` (`request_scope` in Python) to wrap execution after middleware has verified a message. The scope receives the verified payload and an operation callback. It supplies `assertActive` to that callback, keeping both handler execution and the final reply within the same lifetime. `publicationGuard` (`publication_guard`) checks ordinary and durable publication; durable publication checks again after acknowledgement. The shared client does not interpret account state or import application authorization code. Authentication failures log the subject and error without logging the original token-bearing payload.

### JetStream Object Store (TypeScript)

The pinned `@nats-io/obj` patch in `patches/` deletes the exact temporary consumer created for each Object Store read, including failed and cancelled reads. Stream completion waits for deletion, so repeated Blob reads do not exhaust the account consumer limit. The SDK still validates the Object Store digest. Every consuming workspace applies this patch; native storage acceptance tests cover completion, corrupted bytes and cancellation. Recheck this patch when changing the SDK version.

`getObject(bucket, name, { signal, maxBytes })` optionally cancels transfers with an `AbortSignal` and enforces a byte cap against both metadata and received chunks. Cancellation waits for the read consumer to close and releases the reader lock. Media workers combine their job and account signals at this boundary, so stopping during a stalled download does not wait for the whole object.

```typescript
// Create an Object Store bucket
const os = await natsService.createObjectStore('my-bucket', {
    description: 'My object store',
    maxBytes: 1024 * 1024 * 100  // 100MB
})

// Or open an existing bucket
const os = await natsService.getObjectStore('my-bucket')

// Store an object (bytes) in an existing bucket
const data = new TextEncoder().encode('Hello World')
await natsService.putObject('my-bucket', 'hello.txt', data)

// Store from a ReadableStream in an existing bucket
await natsService.putObjectFromReadable('my-bucket', 'large-file.bin', readableStream)

// Retrieve an object as bytes
const content = await natsService.getObject('my-bucket', 'hello.txt')

// Retrieve as a stream
const stream = await natsService.getObjectStream('my-bucket', 'large-file.bin')

// Get object metadata
const info = await natsService.getObjectInfo('my-bucket', 'hello.txt')

// List all objects
const objects = await natsService.listObjects('my-bucket')

// Delete an object
await natsService.deleteObject('my-bucket', 'hello.txt')

// Delete a bucket
await natsService.deleteObjectStore('my-bucket')
```

### JetStream Streams

Stream reads, writes, consumer acknowledgements and purges operate on native JetStream. Object operations use native NATS Object Store, including permanent organization Blob buckets. The TypeScript batch helpers use a finite native fetch so they return after the requested batch or expiry.

Both packages expose equivalent wrappers over their NATS clients for durable replay logs such as ProseMirror document steps and chat pipeline events. Python uses the same method names in `snake_case` and the same option keys in `snake_case`; compatibility aliases are accepted for the TypeScript option keys where they cross a generic dictionary boundary.

```typescript
// Create or update a stream. Existing subjects are preserved and new subjects
// are merged into the stream config.
await natsService.ensureJetStreamStream({
    name: 'ASSET_STEPS_organization_123',
    subjects: ['asset.document.steps.organization_123.>'],
    retention: 'limits',
    storage: 'file',
    allow_direct: true,
    allow_rollup_hdrs: true,
    max_msgs_per_subject: 10000,
})

// Publish JSON with idempotency and optimistic expectation options.
const ack = await natsService.publishJetStream(
    'asset.document.steps.organization_123.asset_456.conversation',
    { kind: 'STEP', version: 42, step: {} },
    {
        msgID: 'pm-ai-run-step-42',
        expect: {
            streamName: 'ASSET_STEPS_organization_123',
            lastSubjectSequence: 128,
        },
    },
)

// Direct reads return null when the stream or message is genuinely missing.
const last = await natsService.getJetStreamMessage('ASSET_STEPS_organization_123', {
    last_by_subj: 'asset.document.steps.organization_123.asset_456.conversation',
})

const next = await natsService.getJetStreamMessage('ASSET_STEPS_organization_123', {
    seq: (last?.seq ?? 0) + 1,
    next_by_subj: 'asset.document.steps.organization_123.asset_456.conversation',
})

await natsService.purgeJetStreamSubject(
    'ASSET_STEPS_organization_123',
    'asset.document.steps.organization_123.asset_456.conversation',
)
```

Relevant methods:

| Method | Purpose |
|--------|---------|
| `ensureJetStreamStream(config)` | Add or update a stream while preserving existing subjects. |
| `getJetStreamStreamInfo(name)` / `getJetStreamStreamInfoOrNull(name)` | Read stream metadata; return `null` only when the stream is genuinely absent. |
| `publishJetStream(subject, data, options)` | Publish JSON or bytes with `msgID`, expectation, or header options. |
| `getJetStreamMessage(streamName, request)` | Directly read messages by requests such as `last_by_subj`, `seq`, and `next_by_subj`. |
| `ensureJetStreamConsumer(streamName, config)` / `consumeJetStreamMessages(...)` | Create or update a durable pull consumer, then consume explicitly acknowledged messages. |
| `purgeJetStreamSubject(streamName, subject, options)` | Purge one filtered subject completely or through an inclusive stream sequence. |

Python exposes the matching methods as `ensure_jetstream_stream`, `get_jetstream_stream_info`, `get_jetstream_stream_info_or_none`, `publish_jetstream`, `get_jetstream_message`, `ensure_jetstream_consumer`, `consume_jetstream_messages`, `process_jetstream_messages`, and `purge_jetstream_subject`.

### Python

```python
from lixpi_nats_service import NatsService, NatsServiceConfig, generate_self_issued_jwt

# Basic authentication with token
config = NatsServiceConfig(
    servers=["nats://localhost:4222"],
    name="my-service",
    token="your-token"
)

# Or with self-issued JWT (for services that require it)
config_with_jwt = NatsServiceConfig(
    servers=["nats://nats.example.com:4222"],
    name="llm-workers",
    nkey_seed=os.environ["NATS_NKEY_SEED"],
    user_id="svc:llm-workers",
    tls_ca_cert="/path/to/ca.crt"  # Optional TLS CA certificate
)

# Initialize and connect
nats_service = await NatsService.init(config)

# Publish
nats_service.publish("subject.name", {"message": "hello"})

# Subscribe
async def message_handler(data, msg):
    print(f"Received: {data}")

await nats_service.subscribe(
    "subject.name",
    message_handler,
    queue="workers"  # Optional queue group
)

# Request/reply
response = await nats_service.request("subject.name", {"query": "data"})

# Reply handler
async def reply_handler(data, msg):
    return {"result": "processed"}

await nats_service.reply(
    "subject.name",
    reply_handler,
    queue="workers"
)

# Disconnect
await nats_service.disconnect()
```

### JetStream Object Store (Python)

```python
# Create an Object Store bucket
from nats.js.api import ObjectStoreConfig

os = await nats_service.create_object_store("my-bucket", ObjectStoreConfig(
    description="My object store",
    max_bytes=1024 * 1024 * 100  # 100MB
))

# Or open an existing bucket
os = await nats_service.get_object_store("my-bucket")

# Store an object (bytes)
await nats_service.put_object("my-bucket", "hello.txt", b"Hello World")

# Store from a file stream
with open("large-file.bin", "rb") as f:
    await nats_service.put_object_from_readable("my-bucket", "large-file.bin", f)

# Retrieve an object as bytes
content = await nats_service.get_object("my-bucket", "hello.txt")

# Retrieve by streaming to a file
with open("output.bin", "wb") as f:
    await nats_service.get_object_stream("my-bucket", "large-file.bin", f)

# Get object metadata
info = await nats_service.get_object_info("my-bucket", "hello.txt")

# List all objects
objects = await nats_service.list_objects("my-bucket")

# Delete an object
await nats_service.delete_object("my-bucket", "hello.txt")

# Delete a bucket
await nats_service.delete_object_store("my-bucket")
```

## Initializing signed registrations

`NatsRegistrationClient` from `@lixpi/nats-service/registration` delivers a deployment-approved manifest before the ordinary application connection opens:

```typescript
await NatsRegistrationClient.apply({
    servers: process.env.NATS_SERVERS!.split(','),
    password: process.env.NATS_REGISTRATION_PASSWORD!,
    registration: process.env.NATS_APPLICATION_REGISTRATION!,
})
```

The client connects with a restricted bootstrap identity, retries bounded revision conflicts and closes that connection after the broker acknowledges the committed registration. It cannot sign or modify grants. The authority signing seed stays with deployment tooling. Call `NatsService.init()` afterwards with the service's own seed and registered ID. Lixpi's API initializes the complete application manifest; workers then use their ordinary credentials. See the [broker registration protocol](../../../services/nats/documentation/CONFIGURATION.md#registration-protocol).

## Self-Issued JWT Authentication

API, conversion, fidelity, and optional registry clients use self-issued NKey JWTs. The embedded Go admission worker verifies them against registered public keys without contacting Auth0. This credential option generates a token for admission; it does not renew an established session.

### How it works:

1. Service has an NKey seed (secret key)
2. On connection, service generates a JWT signed with its NKey
3. JWT includes service identity (e.g., `svc:llm-workers`)
4. The embedded Go admission worker validates the JWT using the service's public key and returns the scoped NATS user JWT

### TypeScript Example:

```typescript
import { generateSelfIssuedJWT } from '@lixpi/nats-service'

const jwt = generateSelfIssuedJWT(
    nkeySeed: 'SU...',           // Your NKey seed
    userId: 'svc:my-service',    // Service identity
    expiryHours: 1               // Token validity (default: 1 hour)
)

const config = {
    servers: ['nats://nats.example.com:4222'],
    nkeySeed: process.env.NATS_NKEY_SEED,
    userId: 'svc:my-service'
}
```

### Python Example:

```python
from lixpi_nats_service import generate_self_issued_jwt

jwt = generate_self_issued_jwt(
    nkey_seed='SU...',           # Your NKey seed
    user_id='svc:my-service',    # Service identity
    expiry_hours=1               # Token validity (default: 1 hour)
)

config = NatsServiceConfig(
    servers=["nats://nats.example.com:4222"],
    nkey_seed=os.environ["NATS_NKEY_SEED"],
    user_id="svc:my-service"
)
```

## Configuration Options

### Common Options (both languages)

- `servers`: List of NATS server URLs (default: `["nats://localhost:4222"]`)
- `name`: Client name for identification
- `token`: Authentication token
- `user`/`password` (or `pass` in TS): Basic authentication
- `nkey_seed`/`nkeySeed`: NKey seed for self-issued JWT
- `user_id`/`userId`: User ID for JWT subject (used with `nkey_seed`)
- `initial_connect_max_attempts`/`initialConnectMaxAttempts`: Attempts the first connect makes before `init()` fails (default: 9). Reconnects are unaffected and retry forever.

### Python-specific Options

- `tls_ca_cert`: Path to TLS CA certificate
- `max_reconnect_attempts`: Maximum reconnection attempts (-1 for infinite)
- `reconnect_time_wait`: Wait time between reconnections in seconds

### TypeScript-specific Options

- `webSocket`: Use WebSocket transport instead of TCP
- `subscriptions`: Pre-configure subscriptions on connection
- `middleware`: Global message middleware
- `replyMiddleware`: Middleware for reply handlers

## Features

### Connection Management

- Automatic reconnection with configurable retry
- Connection status monitoring
- Graceful shutdown with drain

`init()` resolves only once the connection is established. When the first connect cannot be made it retries on an exponential backoff (0.5s, 1s, 2s, 4s, 8s, then 16s) up to `initialConnectMaxAttempts` / `initial_connect_max_attempts`, which defaults to 9 attempts, roughly 80 seconds of wall clock. That budget covers a Docker cold boot where the NATS hostnames are not yet resolvable and every attempt fails with `EAI_AGAIN`. When the budget runs out `init()` rejects, so a caller never receives a service that is not connected.

When TypeScript `init()` has configured subscriptions, it waits for the broker to process them. A denied subscription closes the startup connection and rejects with `NatsSubscriptionStartupError`, which names the subject and includes the broker error. A connection or broker round-trip failure uses the ordinary retry budget.

Once a connection has been established, every later failure goes through the reconnect path instead, which retries forever on the same backoff and re-registers subscriptions when the connection comes back. A NATS blip after startup never takes the process down.

The broker rejects a connection with the same authorization error whether the credentials are bad or the service that checks them is briefly down, such as an API restarting after a code change. After a rejected attempt the backoff stops growing at 2 seconds, so a client reconnects within a couple of seconds of that service returning. The `onAuthError` callback decides how long rejections may continue before it returns `false` and the client stops.

### Messaging Patterns

- **Publish**: Fire-and-forget messages
- **Subscribe**: Receive messages on a subject
- **Request/Reply**: Synchronous request-response pattern
- **Queue Groups**: Load balancing across multiple subscribers

### JetStream Object Store

- **Bucket Management**: Create, open, delete Object Store buckets
- **Object Operations**: Put, get, delete objects
- **Streaming**: Stream large objects without loading into memory
- **Metadata**: Get object info and list objects in buckets

### Payload Types

- JSON (default): Automatic encoding/decoding
- Buffer: Raw byte data

## Authentication Methods

1. **Token**: Simple token-based auth
2. **User/Password**: Basic authentication
3. **Self-Issued JWT**: Advanced authentication with NKeys (optional, for specific services)

## Examples

See the respective service implementations for real-world usage:
- TypeScript: `services/api/src/NATS/`
- Internal-service auth pattern: `documentation/knowledge/INTERNAL-SERVICE-NATS-AUTH-PATTERN.md`
