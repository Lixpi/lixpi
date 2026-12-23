import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'
import {
    type CanvasCollaborationPresence,
    type CanvasShapeKind,
    type CanvasShapeStyle,
    type ChartSpec,
} from '@lixpi/constants'
import { chartSpecSchema } from './chart-agent-catalog.ts'
import { CanvasAgentOperations } from './canvas-agent-operations.ts'
import {
    CanvasAgentLayoutConflict,
    CanvasAgentLayoutPreviewError,
    type CanvasAgentLayoutSpec,
} from './canvas-agent-layout.ts'
import {
    CANVAS_SHAPE_CONFIGURATION_PROPERTIES,
    CANVAS_SHAPE_PATCH_PROPERTIES,
} from './canvas-node-catalog.ts'
import {
    type CompositionInstance,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type CanvasAgentAccess,
    type CanvasAgentDocumentEdit,
    type CanvasAgentDocumentRole,
    type CanvasCameraEdit,
    type CanvasConnectionEdit,
    type CanvasNodePatch,
    type CanvasPlacement,
    type CanvasShapePatch,
} from './canvas-agent-ports.ts'

type Schema = Record<string, unknown>

const object = (
    properties: Record<string, Schema>,
    required: string[] = [],
): Schema => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
})

// A model reads the root properties of a union as one flat list. The property
// that selects a branch lists its values there, and a property that belongs to
// some branches names them, so the list does not offer it for the others.
const union = (branches: Schema[]): Schema => {
    const branchProperties = branches.map(branch => branch.properties as Record<string, Schema>)
    const selector = Object.keys(branchProperties[0]!).find(
        name => branchProperties.every(properties => Object.hasOwn(properties[name] ?? {}, 'const')),
    )
    const properties: Record<string, Schema> = Object.fromEntries(
        branchProperties.flatMap(Object.entries),
    )

    if (selector) {
        for (const [name, schema] of Object.entries(properties)) {
            const owners = branchProperties.filter(candidate => Object.hasOwn(candidate, name))

            if (owners.length < branches.length) {
                const only = `Only for ${selector} ${owners.map(owner => owner[selector]!.const).join(' or ')}.`
                properties[name] = {
                    ...schema,
                    description: schema.description ? `${only} ${schema.description}` : only,
                }
            }
        }

        properties[selector] = {
            type: 'string',
            enum: branchProperties.map(candidate => candidate[selector]!.const),
        }
    }

    return {
        ...object(properties, selector ? [selector] : []),
        oneOf: branches,
    }
}

const identifier = {
    type: 'string',
    pattern: '^[A-Za-z0-9_.:-]{1,192}$',
}
const coordinate = {
    type: 'number',
    minimum: -1e9,
    maximum: 1e9,
}
const point = object(
    {
        x: coordinate,
        y: coordinate,
    },
    ['x', 'y'],
)
const positiveNumber = {
    type: 'number',
    exclusiveMinimum: 0,
    maximum: 1e9,
}
const zoom = {
    type: 'number',
    minimum: 0.05,
    maximum: 16,
}
const version = {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
}
const pin = object(
    {
        entryId: {
            type: 'string',
            maxLength: 200,
            pattern: '^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$',
        },
        revision: {
            ...version,
            minimum: 1,
        },
    },
    ['entryId', 'revision'],
)
const configuration = {
    type: 'object',
    additionalProperties: true,
}
const ids = {
    type: 'array',
    items: identifier,
    maxItems: 32,
    uniqueItems: true,
}
const dimensions = object(
    {
        width: positiveNumber,
        height: positiveNumber,
    },
    ['width', 'height'],
)
const node = object({ nodeId: identifier }, ['nodeId'])
const title = {
    type: 'string',
    minLength: 1,
    maxLength: 512,
}
const text = {
    type: 'string',
    maxLength: 64000,
}
const role = {
    type: 'string',
    enum: ['content', 'capabilityArtifact'],
}
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'null' }] })
const fraction = {
    type: 'number',
    minimum: 0,
    maximum: 1,
}
const side = {
    type: 'string',
    enum: ['left', 'right', 'top', 'bottom'],
}
const connection = {
    sourceNodeId: identifier,
    targetNodeId: identifier,
    sourceHandle: side,
    targetHandle: side,
    sourcePortId: identifier,
    targetPortId: identifier,
    sourceT: fraction,
    targetT: fraction,
    pathType: {
        type: 'string',
        enum: ['horizontal-bezier', 'orthogonal'],
    },
}
const placement = {
    position: point,
    dimensions,
    parentId: identifier,
    avoidOverlap: { type: 'boolean' },
}

const layoutNodeIds = {
    type: 'array',
    items: identifier,
    minItems: 1,
    maxItems: 128,
}
const layoutGap = {
    type: 'number',
    minimum: 0,
    maximum: 100_000,
}
const layoutSpec = union([
    object(
        {
            operation: { const: 'align' },
            nodeIds: layoutNodeIds,
            alignment: {
                type: 'string',
                enum: ['left', 'center-x', 'right', 'top', 'center-y', 'bottom'],
            },
        },
        ['operation', 'nodeIds', 'alignment'],
    ),
    object(
        {
            operation: { const: 'distribute' },
            nodeIds: layoutNodeIds,
            axis: {
                type: 'string',
                enum: ['x', 'y'],
            },
            gap: layoutGap,
        },
        ['operation', 'nodeIds', 'axis', 'gap'],
    ),
    object(
        {
            operation: { const: 'arrange' },
            nodeIds: layoutNodeIds,
            columns: {
                type: 'integer',
                minimum: 1,
                maximum: 128,
            },
            gap: layoutGap,
        },
        ['operation', 'nodeIds', 'columns', 'gap'],
    ),
])

type ToolDefinition = {
    description: string
    schema: Schema
    intent: 'inspect' | 'execute'
    run: (
        operations: CanvasAgentOperations,
        input: Readonly<Record<string, unknown>>,
    ) => Promise<object>
}

export const WORKSPACE_CANVAS_OPERATION = 'canvas-interaction'

const failureGuidance: Record<string, string> = {
    CANVAS_LEASE_LOST: 'A participant took control of the target. Inspect the canvas for current ownership before proposing another edit.',
    CANVAS_LEASE_PREEMPTED: 'A person took control of the target. Inspect the canvas for current ownership before proposing another edit.',
    CANVAS_NODE_NOT_FOUND: 'The node is absent. Inspect the canvas and use a current node ID.',
    CANVAS_EDGE_NOT_FOUND: 'The connection is absent. Inspect the canvas and use a current edge ID.',
    CANVAS_NODE_PARENT_CYCLE: 'The requested parent would create a cycle. Choose a node outside this grouping.',
    CANVAS_NODE_PATCH_DUPLICATE: 'Send one geometry patch per node.',
    CANVAS_EDGE_SELF_CONNECTION: 'Connect two distinct nodes.',
    CANVAS_MEDIA_SOURCE_REQUIRED: 'Use the public media link supplied in the current turn, or place an uploaded Asset by ID.',
    CANVAS_ASSET_HAS_NO_PLACEABLE_CONTENT: 'This Asset does not have a placeable canvas node type.',
    CANVAS_NODE_HAS_NO_ASSET: 'This node has no editable Asset.',
    CANVAS_NODE_ASSET_CHANGED: 'The node points to a different Asset. Inspect the canvas before editing.',
    CANVAS_REMOVAL_NEIGHBORS_CHANGED: 'The node gained a child or connection while waiting. Inspect the canvas before removing it.',
    CANVAS_REVISION_CONFLICT: 'The graph changed. Inspect the latest canvas and reapply the requested edit to that state.',
    STALE_CANVAS_STATE: 'The graph changed. Inspect the latest canvas and reapply the requested edit to that state.',
    REVISION_CONFLICT: 'The Asset changed. Inspect its current revision before renaming it.',
    CANVAS_DOCUMENT_VERSION_CONFLICT: 'The document changed. Read the current document and recalculate the operation.',
    CANVAS_DOCUMENT_STEP_INVALID: 'The step is incompatible with the current document structure or range. Read the document and correct the step.',
    CANVAS_DOCUMENT_INVALID_EMBEDDED_ASSET: 'An embedded Asset is absent or unavailable to this workspace.',
    CANVAS_DOCUMENT_INVALID_LINK: 'Use a valid web, email, telephone or relative link.',
    CANVAS_DOCUMENT_ARTIFACT_CHANGE_INVALID: 'The step changes fields protected by this Artifact type.',
    NOT_FOUND: 'The Asset or placement is unavailable in this workspace.',
    WORKSPACE_ACCESS_DENIED: 'Current permissions do not allow this workspace action.',
    AGENT_MUTATION_TARGET_NOT_AUTHORIZED: 'The current turn does not authorize changes to this Asset.',
    CANVAS_TARGET_OWNED: 'Another human holds this canvas target.',
    GENERATED_OUTPUT_NOT_FOUND: 'The generated output or lineage changed. Inspect the canvas before continuing.',
    STALE_MEDIA_REQUEST_REVISION: 'The generation request changed. Inspect current status before cancelling it.',
    CANVAS_ASSET_WRITE_BUSY: 'A write is already in flight for this Asset. Read the current document before editing again.',
    DOCUMENT_ROLE_NOT_FOUND: 'This Asset does not contain the requested document role.',
    LEASE_HELD: 'A different workspace currently holds the Asset editing lease.',
    LEASE_INVALID: 'The Asset editing lease has expired or changed.',
    PERMISSION_DENIED: 'The current workspace permissions do not allow this action.',
    ASSET_NOT_ATTACHABLE: 'The Asset is not available for placement.',
    ASSET_ATTACH_CONFLICT: 'The Asset or its placement changed. Inspect the canvas before retrying.',
    SCOPE_DENIES_WORKSPACE: 'The Asset is outside the current workspace scope.',
    TITLE_REQUIRED: 'Use a nonempty title.',
    CANVAS_CHART_SOURCE_NOT_FOUND: 'Inspect the current workspace canvas and choose an available chart as the live data source.',
    CANVAS_CHART_SOURCE_CYCLE: 'Choose a chart source that does not introduce a circular reference.',
    CANVAS_CHART_SOURCE_INCOMPATIBLE: 'Use a chart kind that accepts the selected source data.',
    CANVAS_CHART_INVALID: 'Use search_chart_catalog with a templateId to read a template, copy its kind and definition, and provide its required data fields.',
    INVALID_CANVAS_SHAPE: 'The shape configuration has a missing, unknown or out-of-range field. Use list_canvas_node_types for the accepted fields.',
    CANVAS_NODE_NOT_CONFIGURABLE: 'This node type has no configuration. Use list_canvas_node_types to find configurable node types.',
    CANVAS_COMPOSITIONS_UNAVAILABLE: 'Composition registry access is unavailable for this workspace.',
    CANVAS_COMPOSITION_PIN_MISMATCH: 'The registry did not return the requested composition revision.',
    CANVAS_COMPOSITION_PORT_ENDPOINT_REQUIRED: 'Both typed binding endpoints must be composition nodes.',
    CANVAS_COMPOSITION_PORT_NOT_FOUND: 'Inspect the exact revisions to find the declared logical ports.',
    CANVAS_COMPOSITION_PORT_INCOMPATIBLE: 'The port direction, data type or connection multiplicity is incompatible.',
    CANVAS_COMPOSITION_UPGRADE_REVIEW_REQUIRED: 'The proposed revision has incompatible or unverified changes or requires review.',
    CANVAS_COMPOSITION_REPAIR_NOT_REQUIRED: 'The old revision remains available. Use an authorized upgrade instead.',
    INVALID_CANVAS_COMPOSITION_REPAIR: 'A repair requires an unavailable saved pin, an explicit replacement pin and complete replacement configuration.',
    CANVAS_COMPOSITION_DEPLOYMENT_UNAVAILABLE: 'The existing deployment is unavailable to this visual placement.',
    CANVAS_LAYOUT_CONFLICT: 'The proposed change introduces or worsens canvas layout conflicts. Review the conflicting nodes and suggested coordinates, then preview or submit a corrected edit.',
    CANVAS_LAYOUT_NESTED_SELECTION: 'A layout selection must not include both a node and one of its descendants. Lay out the group or its children separately.',
    CANVAS_LAYOUT_PREVIEW_STALE: 'The canvas changed after this preview. Request a new preview against the current revision.',
    CANVAS_LAYOUT_PREVIEW_MISMATCH: 'The parameters differ from the preview. Apply the exact preview parameters or request a new preview.',
    CANVAS_LAYOUT_SELECTION_REQUIRED: 'Select at least one node to lay out.',
    CANVAS_LAYOUT_SERVER_OWNED: 'The selected placement is managed by a generation operation. Select editable nodes or use the generation tools.',
    CANVAS_ATOMIC_LAYOUT_REVIEW_UNAVAILABLE: 'The generated-output review changes layout and cannot be safely previewed and saved in one agent operation. Review the output through the workspace controls.',
    CANVAS_GENERATION_HAS_GROUPED_CHILDREN: 'The generation contains nodes with unrelated children. Move those children out of the generation grouping before removing it.',
}

const toolDefinitions: Record<string, ToolDefinition> = {
    inspect_canvas: {
        description: 'Read the active workspace canvas. Returns current node IDs, types and configuration, layout conflicts, Asset titles and revisions, connections, viewers, actors, selections, active target ownership and the waiting queue. Use viewers to count people and actors for device sessions, agents, and ownership. Use before acting on an existing canvas object. If the result has a resultReference, use read_tool_result to read the omitted fields before relying on the snapshot.',
        schema: object({}),
        intent: 'inspect',
        run: async operations => await operations.inspect(),
    },
    inspect_canvas_layout: {
        description: 'Read layout diagnostics and world-space node bounds at the current saved canvas revision. Pass nodeIds to focus on their conflicts. Inspect again after editing a diagram to find remaining layout problems.',
        schema: object({ nodeIds: layoutNodeIds }),
        intent: 'inspect',
        run: async (operations, input) => await operations.inspectLayout(input.nodeIds as string[] | undefined),
    },
    layout_canvas: {
        description: 'Preview or atomically apply an explicit layout for the ordered nodeIds. Align uses the first node as the alignment reference. Distribute sets equal gaps along x or y while retaining positions on the other axis. Arrange fills rows in the supplied order using columns and gap. Preview reports positions and conflicts without saving. Apply the identical layout, previewId and expectedRevision from a valid preview.',
        schema: union([
            object(
                {
                    action: { const: 'preview' },
                    layout: layoutSpec,
                },
                ['action', 'layout'],
            ),
            object(
                {
                    action: { const: 'apply' },
                    layout: layoutSpec,
                    previewId: {
                        type: 'string',
                        pattern: '^[0-9a-f]{64}$',
                    },
                    expectedRevision: version,
                },
                ['action', 'layout', 'previewId', 'expectedRevision'],
            ),
        ]),
        intent: 'execute',
        run: async (operations, input) => input.action === 'preview'
            ? await operations.previewLayout(input.layout as CanvasAgentLayoutSpec)
            : await operations.applyLayout(
                input.layout as CanvasAgentLayoutSpec,
                input.expectedRevision as number,
                input.previewId as string,
            ),
    },
    list_canvas_node_types: {
        description: 'List every canvas node type and the live authorized composition revisions, configuration contracts, logical ports and available operations. Use it to choose the node type and exact revision for a requested canvas object.',
        schema: object({}),
        intent: 'inspect',
        run: async operations => await operations.listNodeTypes(),
    },
    get_canvas_composition: {
        description: 'Retrieve an authorized composition revision by exact pin, including configuration fields, dependencies, operations, examples and typed ports.',
        schema: object({ pin }, ['pin']),
        intent: 'inspect',
        run: async (operations, input) => await operations.getComposition(input.pin as CompositionPin),
    },
    navigate_canvas: {
        description: 'Pan, zoom or center your canvas camera. Use a world-space center, relative pan offset or a focus node ID. People following you see the camera move.',
        schema: object({
            center: point,
            offset: point,
            zoom,
            focusNodeId: identifier,
        }),
        intent: 'execute',
        run: async (operations, input) => await operations.navigate(input as CanvasCameraEdit),
    },
    set_canvas_presence: {
        description: 'Show followers your cursor, node or edge selection, menu or submenu, editor selection, side panel, draft connection or media playback. Positions on the canvas use world coordinates. Omit fields to preserve them.',
        schema: object({
            cursor: nullable(point),
            panel: object(
                {
                    isOpen: { type: 'boolean' },
                    mode: {
                        type: 'string',
                        enum: ['capabilities', 'artifacts', 'media', 'aiThreads'],
                    },
                    contextNodeIds: ids,
                    detailsTarget: nullable(
                        object(
                            {
                                kind: {
                                    type: 'string',
                                    enum: ['output', 'branch-marker'],
                                },
                                nodeId: identifier,
                            },
                            ['kind', 'nodeId'],
                        ),
                    ),
                    width: {
                        type: 'number',
                        minimum: 0,
                        maximum: 4096,
                    },
                },
                ['isOpen', 'mode'],
            ),
            connector: nullable(
                object(
                    {
                        source: point,
                        target: point,
                        pathType: connection.pathType,
                        lineStyle: {
                            type: 'string',
                            enum: ['solid', 'dashed'],
                        },
                    },
                    ['source', 'target', 'pathType', 'lineStyle'],
                ),
            ),
            library: nullable(
                object(
                    {
                        kind: {
                            type: 'string',
                            enum: ['media', 'artifacts', 'capabilities'],
                        },
                        selectedId: nullable(identifier),
                        scrollTop: {
                            type: 'number',
                            minimum: 0,
                            maximum: 1e9,
                        },
                    },
                    ['kind', 'selectedId'],
                ),
            ),
            composer: nullable(
                object(
                    {
                        conversationAssetId: nullable(identifier),
                        content: {
                            type: 'object',
                            description: 'The unsent ProseMirror composer document shown to authorized followers.',
                        },
                    },
                    ['content'],
                ),
            ),
            composerSelection: nullable(
                object(
                    {
                        anchor: version,
                        head: version,
                    },
                    ['anchor', 'head'],
                ),
            ),
            playback: nullable(
                object(
                    {
                        nodeId: identifier,
                        time: {
                            type: 'number',
                            minimum: 0,
                        },
                        paused: { type: 'boolean' },
                        rate: {
                            type: 'number',
                            minimum: 0.25,
                            maximum: 4,
                        },
                        volume: fraction,
                        muted: { type: 'boolean' },
                        fullscreen: { type: 'boolean' },
                    },
                    ['nodeId', 'time', 'paused', 'rate', 'volume', 'muted'],
                ),
            ),
            selection: object(
                {
                    nodeIds: ids,
                    edgeIds: ids,
                },
                ['nodeIds', 'edgeIds'],
            ),
            menu: nullable(
                object(
                    {
                        kind: identifier,
                        controlId: identifier,
                        textSelection: object(
                            {
                                anchor: version,
                                head: version,
                            },
                            ['anchor', 'head'],
                        ),
                        nodeId: identifier,
                        edgeId: identifier,
                        position: point,
                    },
                    ['kind'],
                ),
            ),
            caret: nullable(
                object(
                    {
                        nodeId: identifier,
                        field: {
                            type: 'string',
                            enum: ['content', 'title'],
                        },
                        anchor: version,
                        head: version,
                    },
                    ['nodeId', 'anchor', 'head'],
                ),
            ),
        }),
        intent: 'execute',
        run: async (operations, input) => await operations.presence(input as CanvasCollaborationPresence),
    },
    follow_canvas_actor: {
        description: 'Follow the canvas camera of a participant in this workspace. Use a viewer ID for a person or an actor ID for an agent from inspect_canvas. A person is followed on their most recently active device. Pass null to return to your independent camera.',
        schema: object({ actorId: nullable(identifier) }, ['actorId']),
        intent: 'execute',
        run: async (operations, input) => await operations.follow(input.actorId as string | null),
    },
    edit_canvas_geometry: {
        description: 'Move, resize or reparent one or more nodes together. Position is relative to the parent if present and takes precedence over offset. Omit position to preserve world position when changing parent. Set parentId to null to unparent. An agent waits for occupied targets in queue order.',
        schema: object(
            {
                nodes: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 24,
                    items: object(
                        {
                            nodeId: identifier,
                            position: point,
                            offset: point,
                            dimensions,
                            parentId: nullable(identifier),
                        },
                        ['nodeId'],
                    ),
                },
            },
            ['nodes'],
        ),
        intent: 'execute',
        run: async (operations, input) => await operations.editGeometry(input.nodes as CanvasNodePatch[]),
    },
    edit_canvas_connection: {
        description: 'Create, update or remove a canvas connection. Connect takes the two endpoint node IDs. Include sourcePortId and targetPortId to create a typed composition binding. Update and disconnect take the existing edge ID. Omit handles and pathType to use the current canvas defaults. Explicit pathType accepts horizontal-bezier (curved) or orthogonal (right-angled). The default orthogonal router attempts to avoid nodes but may not find a route. Set a handle or path type only when requested. After edits, inspect the canvas and check that every intended connection is saved; retry stale writes against the latest state.',
        schema: union([
            object(
                {
                    action: { const: 'connect' },
                    ...connection,
                },
                ['action', 'sourceNodeId', 'targetNodeId'],
            ),
            object(
                {
                    action: { const: 'update' },
                    edgeId: identifier,
                    ...connection,
                },
                ['action', 'edgeId'],
            ),
            object(
                {
                    action: { const: 'disconnect' },
                    edgeId: identifier,
                },
                ['action', 'edgeId'],
            ),
        ]),
        intent: 'execute',
        run: async (operations, input) => await operations.editConnection(input as CanvasConnectionEdit),
    },
    create_canvas_node: {
        description: 'Create a workspace document, draw a native shape or chart, place an available Asset or composition revision, or duplicate an existing node. A chart takes the sample chart spec of a template read with search_chart_catalog, keeping its kind and definition and populated with the user\'s data. A composition takes an exact authorized pin and configuration and can reference an existing authorized deployment. Placement does not allocate compute. Use this tool when the person asks for a canvas result or the active workflow needs a shared placement. Otherwise deliver requested content in the conversation reply. A document takes a title. Shapes take their text, textColor and style. Supply exact world coordinates or a position relative to a parent. An overlapping position is rejected with layout feedback. Omit position to find a free position near your camera center.',
        schema: union([
            object(
                {
                    ...placement,
                    kind: { const: 'document' },
                    title,
                    content: text,
                },
                ['kind', 'title'],
            ),
            object(
                {
                    ...placement,
                    kind: { const: 'shape' },
                    ...CANVAS_SHAPE_CONFIGURATION_PROPERTIES,
                },
                ['kind', 'shape'],
            ),
            object(
                {
                    ...placement,
                    kind: { const: 'asset' },
                    assetId: identifier,
                },
                ['kind', 'assetId'],
            ),
            object(
                {
                    ...placement,
                    kind: { const: 'duplicate' },
                    sourceNodeId: identifier,
                },
                ['kind', 'sourceNodeId'],
            ),
            object(
                {
                    ...placement,
                    kind: { const: 'chart' },
                    chart: chartSpecSchema,
                },
                ['kind', 'chart'],
            ),
            object(
                {
                    ...placement,
                    kind: { const: 'composition' },
                    pin,
                    configuration,
                    deploymentId: identifier,
                },
                ['kind', 'pin', 'configuration'],
            ),
        ]),
        intent: 'execute',
        run: async (operations, input) => await operations.place(
            input as CanvasPlacement,
            input.kind === 'document'
                ? {
                    title: input.title as string,
                    content: input.content as string | undefined,
                }
                : input.kind === 'shape'
                    ? { shape: {
                        shape: input.shape as CanvasShapeKind,
                        style: (input.style ?? {}) as CanvasShapeStyle,
                        ...(input.text === undefined ? {} : { text: input.text as string }),
                        ...(input.textColor === undefined ? {} : { textColor: input.textColor as string }),
                    } }
                    : input.kind === 'chart'
                        ? { chart: input.chart as ChartSpec }
                        : input.kind === 'composition'
                            ? { composition: {
                                pin: input.pin as CompositionPin,
                                configuration: input.configuration as CompositionInstance['configuration'],
                                ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId as string }),
                            } }
                            : input.kind === 'asset'
                                ? { assetId: input.assetId as string }
                                : { sourceNodeId: input.sourceNodeId as string },
        ),
    },
    configure_canvas_node: {
        description: 'Change a canvas node\'s configuration. For a chart, supply the complete replacement chart spec. Include its current definition unless the chart changes to another template or revision. For a composition, supply changed configuration fields and an exact pin only when the user requests a revision upgrade. To explicitly repair a missing or inaccessible pin, set repair true, supply the user-selected replacement pin and complete replacement configuration. Repair requires human approval and checks all saved bindings. Set deploymentId to null only to remove the visual deployment reference when requested. For shapes, change the shape kind, style or text. Omitted fields keep their current value. Set fill, border, shadow, text or textColor to null to remove them. Use list_canvas_node_types for the configurable types and accepted values.',
        schema: object(
            {
                nodeId: identifier,
                ...CANVAS_SHAPE_PATCH_PROPERTIES,
                chart: chartSpecSchema,
                configuration,
                pin,
                deploymentId: nullable(identifier),
                repair: { type: 'boolean' },
            },
            ['nodeId'],
        ),
        intent: 'execute',
        run: async (operations, input) => {
            const {
                nodeId,
                ...patch
            } = input

            return await operations.configure(
                nodeId as string,
                patch as CanvasShapePatch & {
                    chart?: ChartSpec
                    configuration?: Record<string, unknown>
                    pin?: CompositionPin
                    deploymentId?: string | null
                    repair?: boolean
                },
            )
        },
    },
    delete_canvas_node: {
        description: 'Remove a canvas placement and its incident connections. Direct children stay on the canvas at their world positions. The standard Asset reference lifecycle applies.',
        schema: node,
        intent: 'execute',
        run: async (operations, input) => await operations.remove(input.nodeId as string),
    },
    rename_canvas_asset: {
        description: 'Rename the Asset behind a canvas node, including its other placements. Use its current Asset revision from inspect_canvas.',
        schema: object(
            {
                nodeId: identifier,
                title,
                expectedRevision: version,
            },
            ['nodeId', 'title', 'expectedRevision'],
        ),
        intent: 'execute',
        run: async (operations, input) => await operations.rename(
            input.nodeId as string,
            input.title as string,
            input.expectedRevision as number,
        ),
    },
    import_canvas_media: {
        description: 'Import a public media URL supplied in this conversation turn and place it on the shared canvas. To place a file already uploaded to the workspace, use its Asset ID with the placement tool.',
        schema: object(
            {
                url: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 8192,
                },
                ...placement,
            },
            ['url'],
        ),
        intent: 'execute',
        run: async (operations, input) => await operations.importMedia(input.url as string, input as CanvasPlacement),
    },
    read_canvas_document: {
        description: 'Read a document at any authorized workspace node discovered with inspect_canvas. Use content for an ordinary document or capabilityArtifact for an editable Artifact. Omit passage to read the whole document. To read specific top-level blocks, supply a zero-based start and count. Supply expectedVersion on subsequent reads to stay on the same revision.',
        schema: object(
            {
                nodeId: identifier,
                role,
                passage: object(
                    {
                        start: version,
                        count: {
                            type: 'integer',
                            minimum: 1,
                            maximum: 128,
                        },
                        expectedVersion: version,
                    },
                    ['start', 'count'],
                ),
            },
            ['nodeId', 'role'],
        ),
        intent: 'inspect',
        run: async (operations, input) => await operations.readDocument(
            input.nodeId as string,
            input.role as CanvasAgentDocumentRole,
            input.passage as {
                start: number
                count: number
                expectedVersion?: number
            } | undefined,
        ),
    },
    edit_canvas_document: {
        description: 'Edit the shared document behind a canvas node at its current version. Provide one ProseMirror step for rich editing, a text replacement with absolute ProseMirror from/to positions, a chart spec and absolute block boundary position to insert a chart, or a serialized JSON array of top-level nodes for a deliberate full replacement. Supply raw steps as serialized JSON. Call read_canvas_document before editing. Read a template with search_chart_catalog before inserting a chart, keep its kind and definition, and include actual data.',
        schema: object(
            {
                nodeId: identifier,
                role,
                expectedVersion: version,
                edit: union([
                    object(
                        { stepJson: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 128000,
                        } },
                        ['stepJson'],
                    ),
                    object(
                        {
                            text,
                            from: version,
                            to: version,
                        },
                        ['text', 'from', 'to'],
                    ),
                    object(
                        {
                            chart: chartSpecSchema,
                            position: version,
                        },
                        ['chart', 'position'],
                    ),
                    object(
                        { contentJson: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 128000,
                        } },
                        ['contentJson'],
                    ),
                ]),
            },
            ['nodeId', 'role', 'expectedVersion', 'edit'],
        ),
        intent: 'execute',
        run: async (operations, input) => await operations.editDocument(
            input.nodeId as string,
            input.role as CanvasAgentDocumentRole,
            input.expectedVersion as number,
            input.edit as CanvasAgentDocumentEdit,
        ),
    },
}

export const createCanvasAgentTools = (access: CanvasAgentAccess): CapabilityAgentRegistration[] =>
    Object.entries(toolDefinitions).map(
        ([name, tool]) => ({
            kind: 'tool',
            externalSession: true,
            name,
            description: tool.description,
            schema: tool.schema,
            intent: tool.intent,
            operationFamilies: tool.intent === 'execute' ? [WORKSPACE_CANVAS_OPERATION] : [],
            execute: async (input, context) => {
                const session = await access(context)

                try {
                    const operations = new CanvasAgentOperations(session)

                    return {
                        status: 'completed',
                        data: await tool.run(operations, input),
                    }
                } catch (error) {
                    session.signal.throwIfAborted()
                    const code = error instanceof Error ? error.message : ''
                    const message = Object.hasOwn(failureGuidance, code) ? failureGuidance[code] : undefined

                    if (!message)
                        throw error

                    return {
                        status: 'error',
                        error: {
                            code,
                            message,
                            recoverable: true,
                            ...(error instanceof CanvasAgentLayoutConflict ? { layout: error.feedback } : {}),
                            ...(error instanceof CanvasAgentLayoutPreviewError ? { revision: error.revision } : {}),
                        },
                    }
                }
            },
        }),
    )
