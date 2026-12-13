# Capabilities

Suppose a researcher asks an agent to add the findings of a code review to a shared document. The agent needs to locate the right document, read the current version and make an edit that other people can see. Lixpi's **Workspace Canvas** Capability supplies the instructions and operations for that work. The API determines whether this agent may use them on this document.

## What a module contributes

A Capability module owns its domain behavior, public contracts and entry package. It can include additional Tool and Skill packages, domain experts and Artifact types. The host registers the module once and supplies infrastructure such as document access and storage through typed interfaces. A module's internal packages stay together under one entry in the user-facing catalog.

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

At the start of an invocation, Lixpi combines the installed module entries with the host's conversation operations. The agent discovers the entries available for that invocation. Loading instructions, invoking an operation and assigning responsibility to another agent have different consequences.

| Entry | What the agent receives | What using it does |
| --- | --- | --- |
| Skill | Instructions and authorized resources from a sealed package. | Adds context. A turn can pin the exact files it used. |
| Tool | A description and a schema for the arguments. | Requests a registered operation. The API checks the arguments and the target before allowing effects. |
| Domain expert | A task contract and a declared execution scope. | Starts a focused agent or workflow within the intersection of the expert's scope and the caller's authority. |

A packaged Tool can bind its inputs to a directed acyclic graph of allowed actions. The workflow runner can execute independent ready steps concurrently and pass their outputs to later steps. The manifest can declare dependencies and conditions. The host must already have registered the executable actions.

## From a request to a shared edit

1. The agent can load the Canvas Skill to learn how to identify a node and edit its backing document. The Skill gives instructions. Access still comes from the current workspace and execution grant.
2. The agent uses `inspect_canvas` to find the placement and `read_canvas_document` to read the content and version. Multiple placements can refer to the same [Asset](./system-architecture.md#one-identity-for-retained-work).
3. The agent calls `edit_canvas_document` with the expected version and a typed change. It can provide a ProseMirror step or a replacement for a specific text range. A version conflict requires a fresh read and a recalculated edit.
4. The API checks the active attempt, workspace, target and lease before committing. The resulting [document transaction](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed) gives every authorized editor the same change to apply.

The built-in graph can call the registered tools through its runner. Supported [external harnesses](./agent-harnesses.md#claude-code-codex-and-custom-harnesses) can reach permitted workspace operations through a private MCP relay. The API checks current permissions in either case. An invalid argument produces a diagnostic that identifies what the caller needs to correct.

## Context and delegated authority

An explicit reference in a prompt identifies a source the user wants the agent to consider. Discovery and mixed modes can also select workspace-visible sources under their own rules. The API checks access before expanding a document or Artifact. An identifier copied from a model response, a tool result or a file cannot by itself grant access to that resource.

This matters in an [agent swarm](./agent-swarms.md). The lead can ask a worker to review a document without granting it permission to edit. A worker that delegates part of the review can narrow the sources, operations and file access further. A Skill describing how to write to a file cannot expand those permissions.

## What survives a run

A **Capability Run** records execution state, history and results. An **Artifact** is a retained instance of a registered type, with its own schema and presentation. It has an Asset identity, so a workspace can place it, a conversation can reference it and an authorized agent can return to it later. An ordinary edit to an existing document can simply advance that document's version.

For long investigations, Lixpi reconstructs context from bounded history pages, checkpoints, retained tool results and source references. Built-in compaction can reuse a saved summary or generate one through the authorized model route. Metered hosted requests retain usage receipts. Local routes have their own admission checks.

If a workflow pauses for clarification, the checkpoint identifies the continuation waiting for an answer. A matching answer resumes with the completed operations and limits intact. An unrelated instruction goes through the session's queue or correction path. A completed run records what the system executed. The researcher still needs the underlying evidence to judge the result.
