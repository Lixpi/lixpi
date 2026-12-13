# ProseMirror transactions

A researcher edits a paragraph while a colleague has the same document open. Later, an agent updates the document while both browsers are closed. In each case, the next reader can start from a saved snapshot and follow an ordered sequence of changes. Lixpi can construct, apply and replay a **ProseMirror transaction** on the server without mounting an editor.

A transaction can contain several **steps**. Each step describes a change to a particular document state, such as replacing a range or adding a mark. Lixpi sends the steps across the network. Local editor state such as the selection stays with the view. The document version advances by the number of steps, so a transaction containing three steps can take a document from version 40 to 43.

## A document engine without a browser

A document kind pairs a versioned schema with rules for creating an empty document and parsing stored JSON. The browser and API build registries from the same definitions. Content, titles, metadata, conversations and provenance have distinct schemas or roles. Installed [Capability modules](./capabilities.md) can register their own Artifact document kinds.

The API resolves the kind from the Asset and the role being edited. Its headless engine builds a ProseMirror `EditorState` from the snapshot or an empty document. To replay a change, it decodes the step with `Step.fromJSON`, applies it through `state.tr.step` and advances the state with `state.apply`. Server code can also construct a transaction directly, inspect the resulting document and serialize it with `doc.toJSON()`.

A backend job can produce a snapshot and the steps that led to it entirely in memory. This example starts with an empty content document and inserts text at the initial selection.

```typescript
import { HeadlessProseMirrorEngine } from '@lixpi/prosemirror/backend/headless-engine'
import {
    createCoreDocumentKindRegistry,
    DOCUMENT_TYPE,
} from '@lixpi/prosemirror/shared/document-kinds'

const engine = new HeadlessProseMirrorEngine({
    registry: createCoreDocumentKindRegistry(),
    kindId: DOCUMENT_TYPE.ASSET_CONTENT,
})
const change = engine.applyTransaction(engine.state.tr.insertText('Benchmark review'))
const steps = change.transaction.steps.map(step => step.toJSON())
const snapshot = engine.snapshot()
```

The insertion advances `engine.version` from zero to one. A second engine starting from the same empty document can replay the serialized step with `applyStepJson` and produce the same snapshot. Neither engine needs a DOM, editor view, network connection or running broker. Making that result the current version of a shared Asset requires the access checks and storage operations below.

## Two ways to commit a change

| Writer | What happens first | What follows |
| --- | --- | --- |
| A person editing a shared document | The API appends accepted steps to JetStream. | Other editors can apply them immediately. The API later folds them into a saved snapshot. |
| The API projecting a conversation or applying an agent's canvas edit | The API stores the new snapshot bytes and commits its pointer with a record of the steps awaiting publication. | A publisher sends those steps to JetStream. Editors receive them through the same document feed. |

The order matters when a process stops midway. A human edit can be ahead of the saved snapshot. A server-authored snapshot can be ahead of the live feed. Recovery has to know which side still has work to do.

## From a keystroke to every authorized view

An editor obtains the Asset's edit lease for its workspace. Editors in that workspace can collaborate under the lease. Another workspace that references the same Asset sees it read-only while the lease is held. Some roles have tighter rules. Provenance is sealed, and the API owns the transcript of a managed conversation.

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
      "summary": "The API verifies access and the edit lease. It checks the **expected version** before appending steps.",
      "detail": "The API checks the workspace and document role on submission. Settlement replays the accepted steps against the shared schema.",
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

The editor applies each local transaction immediately. It keeps the pending steps, their original documents and a unique message ID per step. It normally batches changes for 100 ms and can send up to 50 steps at once. The browser sends `asset.document.submitSteps` over its NATS WebSocket with the Asset, role, workspace, holder, lease and expected version.

The API checks the caller's access, the document role and the live lease. The step transport compares the expected version with the current head. It publishes each step separately with its message ID and the last JetStream sequence observed for that subject. If another writer advances the subject first, the stale append fails. Earlier steps in the same batch may already have succeeded.

## How NATS distributes the steps

For document edits, the API uses one file-backed JetStream stream per organization, named `ASSET_STEPS_<organization>`. A document has its own subject inside the stream. A user's live feed has a different address.

| Address | Purpose |
| --- | --- |
| `asset.document.steps.<organization>.<asset>.<role>` | The ordered steps and control events that the API can replay. |
| `asset.document.events.<user-token>.<organization>.<asset>.<role>` | The live events the API relays to an authorized user's subscribed views. |
| `asset.document.resume` | A request for snapshot metadata, missing events and, when requested, a live relay. |

A mounted editor subscribes to its expected live subject **before** it asks to resume. The API authorizes the workspace and document, opens the relay and returns the exact live subject for the editor to verify. The relay periodically rechecks workspace, organization and Asset access. A snapshot-only read can skip the relay. Each authorized subscriber receives the updates, including the editor that submitted them.

Suppose one edit to a document lands at JetStream sequence 810, another document receives sequence 811 and the next edit to the first document lands at 812. The two edits can still be consecutive document versions 41 and 42. For the second append the expected last sequence on the first subject was **810**. Using the stream's latest global position (811) would incorrectly treat an unrelated edit as a conflict. The envelope's logical counter, `subjectSeq`, also differs from this JetStream sequence.

The **document version** orders edits within one role of an Asset. The **stream cursor** also tracks control messages that leave the document unchanged. The **Asset revision** protects changes to the surrounding record in DynamoDB. The **lease** identifies who may write. All four can change independently.

## Concurrent edits and reconnects

Suppose two editors start at version 40. One inserts a heading. The other has already typed a correction further down the page, at a position that the new heading shifts.

1. The first editor's step becomes version 41. Its sender recognizes its own client and message IDs in the echo and retires the pending step, even if the reply was lost.
2. The second editor receives the remote step or discovers a conflict on submit. To rebase, it temporarily undoes pending local steps in reverse order, applies the accepted step and maps the local positions through the change.
3. It reapplies the local steps that still make sense and resubmits them against the new version. If the first edit removed a target entirely, a step may no longer map or apply.

The editor buffers out-of-order updates. On a gap or conflict it requests replay in bounded pages, advancing through the events actually returned until it reaches the latest cursor. Conversation views also resume on reconnect. With no pending edits, a view can fetch a newer snapshot over authenticated HTTPS and replay only later steps. With unsent changes, it asks for events relative to its local version so it can rebase without overwriting its draft.

## What JetStream and DynamoDB retain

After a pause in editing, the API loads the previous snapshot and applies later steps through the headless engine. Settlement checks the document against its schema and validates embedded references as required by the role. It serializes the result as UTF-8 JSON and computes its SHA-256 hash.

| Store | What it holds |
| --- | --- |
| JetStream step stream | Recent changes for replay. The configured bounds are seven days, 256 MiB per organization stream and 10,000 messages per subject. Any of these limits can shorten the available history. |
| NATS Object Store | Immutable snapshot bytes in `blobs-<organization>-files` under `sha256/<first two hex digits>/<hash>`. The same bytes can share one object within the organization. |
| DynamoDB `ASSETS` | The current pointer under `documents[role]`, including its Blob hash, document version, schema version, byte size and update time. The Asset has a separate revision. |
| DynamoDB `BLOBS` and `BLOB_REFERENCES` | The organization's content record and the links from owners to those bytes. These links determine when old content is eligible for collection. |

The API writes the object first. A conditional DynamoDB transaction then checks the Asset revision and unexpired edit lease, advances the pointer, updates reference records and refreshes the relevant projections. If the condition fails, the stored object alone cannot make that snapshot current. Replacing a pointer releases its previous reference without removing content still in use elsewhere.

For ordinary client edits the API schedules settlement after one second of inactivity. After a successful settlement it leaves a five-minute replay window before attempting to purge through the incorporated sequence. A client opening the document later can retrieve the snapshot through the API and read any newer steps. Bounded retention makes successful settlement essential.

## An agent writes while every editor is closed

Consider an assistant answering a question in a [multi-agent session](./agent-swarms.md). The API retains the user message and accepted assistant text under the current execution's authority. It starts the first text flush promptly, batches later fragments and drains pending text at model and tool boundaries. A status update or task notification has its own event path.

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

The conversation projector assembles the retained messages into a typed thread and checks it against the schema. It finds the first and last differences from the saved document, replaces that range in a transaction and verifies that the result equals the intended thread. An identical thread needs no new step. A changed thread advances the version by the actual number of steps.

The API saves the resulting snapshot and commits the pointer, the conversation's projection progress and a **publication outbox** entry together under the current owner's authority. The outbox records which steps still need to reach JetStream. A publisher uses the Asset ID, target version and step hash to give each transcript step a stable message ID. If it stops after the commit, recovery drains the outbox. If it stops after publication, it can recognize versions already present before releasing the saved batch.

An agent editing a canvas document or Capability Artifact uses a related path. The API checks the attempt, workspace, target and edit lease, applies the typed step to the current document and commits a pending publication with the snapshot pointer. Later writes to that document wait for publication. A retry can match the step ID and version in replay to confirm that an earlier publish succeeded.

When a reader returns, the same resume request finds the saved document and any missing steps. No browser had to stay open to collect tokens, reconstruct the answer or save the result. The [service network](./system-architecture.md#the-service-network) carries the changes, and the [agent harness](./agent-harnesses.md) supplies the execution that produced them.
