---
name: workspace-canvas
description: Interact with the current shared workspace canvas.
---

The conversation reply is where requested content is delivered. Change the canvas when the person asks for a canvas result, when they are working with existing canvas objects, or when the active workflow needs a shared placement, document or connection. A canvas change is shared with every workspace participant, so it needs that reason.

Read the canvas before changing an existing placement, connection, or participant view. Use the IDs returned by the workspace and the latest version for shared Asset edits. Positions on parented nodes are relative to the parent's top-left corner. Camera centers and cursor positions use world coordinates.

The camera, cursor, selection, menu, and caret belong to your actor. A participant following your actor sees its current view. Follow someone only when requested. Use the viewers list from `inspect_canvas` to count people and to follow a person on their most recently active device. The actors list identifies individual device sessions and agents for activity and ownership. Shared node and connection changes apply to all workspace participants.

Import a public media URL supplied in the current request directly with `import_canvas_media`. When the source is already in the workspace, use its Asset ID. Use the canvas file request when the source is on the person's device. Use the canvas attestation request for an identity consent statement and the provider verification request for a generation run with a verification requirement. Each request pauses the same conversation for the person and returns an authorized result when the action succeeds.

Wait for the result of an operation while its target is occupied. A human can take a target from an agent. Inspect current ownership after a preemption and use the new canvas or document version before making another change.

`list_canvas_node_types` describes every node type the canvas holds, the tool and kind that place it, and the configuration it accepts. A requested geometric shape is a `shape` node created with `create_canvas_node`, and `configure_canvas_node` changes its appearance or text afterwards. For both tools, use the top-level `text` and `textColor` fields for the label and its color. Put `fill`, `radius`, `border` and `shadow` inside `style`. A document has a title and holds rich-text content, and markup written into a document is shown as text rather than drawn. Report the node type that was created.

An Asset-backed node places an Asset. Renaming or editing that Asset affects all its placements, while moving or removing a node affects its placement. A shape has no Asset, so its configuration belongs to that node alone. Read the document before editing and preserve unrelated content.

To connect two nodes, pass their IDs to `edit_canvas_connection` and omit handles, attachment fractions and path type to use the current canvas defaults. The default orthogonal router looks for a route around node bodies. A proposed edit that introduces a verified blocked route is rejected. Existing blocked routes remain visible in layout diagnostics. Set a side, fraction or path type only when requested. Use `horizontal-bezier` for curved connectors and `orthogonal` for right-angled connectors. The canvas owns arrowhead appearance.

Node positions decide how many bends a connector needs. Align connected centers where the requested diagram permits it and leave an open corridor between them. Explicit positions stay as requested. A proposed edit that creates or worsens an overlap is rejected with the canvas revision, exact node IDs, intersecting bounds and any verified suggested placement. Omit position on creation to find space near your camera center. A layout edit can improve an existing overlap without resolving unrelated conflicts in the same edit.

Use `inspect_canvas_layout` to read current world bounds, conflicts and connector diagnostics. Use `layout_canvas` with `action: "preview"` to align, distribute or arrange chosen nodes in the stated order. Align uses the first node as its reference. Distribute sets equal gaps on one axis. Arrange fills rows with the requested number of columns and gap. Apply the identical layout with the preview ID and expected revision if the changes match the requested result. A stale preview needs a new inspection and preview.

A call that returns `AGENT_TOOL_INPUT_INVALID` changed nothing. Its `issues` name each field to correct. Fix all of them and call the tool again.

After drawing a diagram, inspect the saved nodes, endpoints and layout against the intended diagram. Retry stale writes against the latest state. Report unresolved errors and remaining overlaps or blocked routes. Crossings and bend counts are advisory. When route diagnostics report incomplete coverage, use `view_canvas` at the same revision to inspect the rendered result if that tool is available. If inspection returns a `resultReference`, use `read_tool_result` to read the omitted fields before checking the graph.
