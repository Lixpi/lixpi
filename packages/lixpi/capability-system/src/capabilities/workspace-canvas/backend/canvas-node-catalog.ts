import {
    CANVAS_NODE_TYPES,
    CANVAS_SHAPE_BORDER_STYLES,
    CANVAS_SHAPE_KINDS,
    CANVAS_SHAPE_LIMITS,
    type CanvasNodeType,
    type CanvasShapeKind,
} from '@lixpi/constants'
import { chartSpecSchema } from './chart-agent-catalog.ts'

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

const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'null' }] })

const bounded = (
    minimum: number,
    maximum: number,
): Schema => ({
    type: 'number',
    minimum,
    maximum,
})

const hexColor = {
    type: 'string',
    pattern: '^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$',
    description: 'Hex color: #rgb, #rgba, #rrggbb or #rrggbbaa.',
}

const shapeStyle = object({
    fill: {
        ...nullable(hexColor),
        description: 'Background fill. Omit for the canvas theme surface; null for no fill.',
    },
    radius: {
        ...bounded(0, CANVAS_SHAPE_LIMITS.radius),
        description: 'Rectangle corner radius in canvas units. Omit for the canvas theme radius. An ellipse ignores it.',
    },
    border: {
        ...nullable(
            object(
                {
                    width: bounded(0, CANVAS_SHAPE_LIMITS.borderWidth),
                    style: {
                        type: 'string',
                        enum: [...CANVAS_SHAPE_BORDER_STYLES],
                    },
                    color: hexColor,
                },
                ['width', 'style', 'color'],
            ),
        ),
        description: 'Outline. Omit for the canvas theme border; null for no border.',
    },
    shadow: {
        ...nullable(
            object(
                {
                    offsetX: bounded(-CANVAS_SHAPE_LIMITS.shadowOffset, CANVAS_SHAPE_LIMITS.shadowOffset),
                    offsetY: bounded(-CANVAS_SHAPE_LIMITS.shadowOffset, CANVAS_SHAPE_LIMITS.shadowOffset),
                    blur: bounded(0, CANVAS_SHAPE_LIMITS.shadowBlur),
                    spread: bounded(-CANVAS_SHAPE_LIMITS.shadowSpread, CANVAS_SHAPE_LIMITS.shadowSpread),
                    color: hexColor,
                },
                ['offsetX', 'offsetY', 'blur', 'spread', 'color'],
            ),
        ),
        description: 'Drop shadow in canvas units. Omit for the canvas theme shadow; null for no shadow.',
    },
})

const shapeKind = {
    type: 'string',
    enum: [...CANVAS_SHAPE_KINDS],
    description: 'Geometry of the shape. An ellipse with equal width and height is a circle.',
}

const shapeText = {
    type: 'string',
    maxLength: CANVAS_SHAPE_LIMITS.textLength,
    description: 'Plain text centered inside the shape. Markup is shown as literal text.',
}

// Schema properties for a shape's configuration, shared by creation and
// later configuration so both accept the same values.
export const CANVAS_SHAPE_CONFIGURATION_PROPERTIES = {
    shape: shapeKind,
    style: {
        ...shapeStyle,
        description: 'The shape background, corner radius, border and shadow. Omitted fields use the canvas theme. Set label color using the top-level textColor field.',
    },
    text: shapeText,
    textColor: {
        ...hexColor,
        description: 'Hex color of the label. Pass textColor at the top level alongside text and style. Omit for the canvas theme text color.',
    },
} satisfies Record<string, Schema>

// The configuration patch for an existing shape. Text and text color accept
// null to remove them; a style field set to null removes that part.
export const CANVAS_SHAPE_PATCH_PROPERTIES = {
    shape: shapeKind,
    style: {
        ...shapeStyle,
        description: 'The shape background, corner radius, border and shadow to change. Set label color using the top-level textColor field.',
    },
    text: nullable(shapeText),
    textColor: {
        ...nullable(hexColor),
        description: 'Hex color of the label. Pass textColor at the top level alongside text and style. Set it to null to restore the theme color.',
    },
} satisfies Record<string, Schema>

export const CANVAS_SHAPE_DEFAULT_DIMENSIONS = {
    rectangle: {
        width: 240,
        height: 160,
    },
    ellipse: {
        width: 160,
        height: 160,
    },
} as const satisfies Record<CanvasShapeKind, {
    width: number
    height: number
}>

type CanvasNodeCreation = {
    tool: string
    kind?: string
}

export type CanvasAgentNodeType = {
    type: CanvasNodeType
    description: string
    assetBacked: boolean
    // Ways an agent can place this node type. Empty when only the system
    // creates it.
    creation: CanvasNodeCreation[]
    configuration?: {
        tool: string
        schema: Schema
    }
}

const assetPlacement = [{
    tool: 'create_canvas_node',
    kind: 'asset',
}, {
    tool: 'create_canvas_node',
    kind: 'duplicate',
}]

const entries = {
    document: {
        description: 'A rich-text document Asset. Read and change its content with read_canvas_document and edit_canvas_document.',
        assetBacked: true,
        creation: [{
            tool: 'create_canvas_node',
            kind: 'document',
        }, ...assetPlacement],
    },
    mediaDocument: {
        description: 'An uploaded document file shown as a preview.',
        assetBacked: true,
        creation: assetPlacement,
    },
    image: {
        description: 'An image Asset.',
        assetBacked: true,
        creation: [...assetPlacement, { tool: 'import_canvas_media' }],
    },
    video: {
        description: 'A video Asset with playback controls.',
        assetBacked: true,
        creation: [...assetPlacement, { tool: 'import_canvas_media' }],
    },
    audio: {
        description: 'An audio Asset with playback controls.',
        assetBacked: true,
        creation: [...assetPlacement, { tool: 'import_canvas_media' }],
    },
    capabilityArtifact: {
        description: 'An editable Capability Artifact Asset. Its content uses the capabilityArtifact document role.',
        assetBacked: true,
        creation: assetPlacement,
    },
    operationStatus: {
        description: 'The status of an upload or media generation. The system creates, updates and removes it.',
        assetBacked: false,
        creation: [],
    },
    branchOrigin: {
        description: 'A temporary generation lineage marker that the system creates.',
        assetBacked: false,
        creation: [],
    },
    branchFork: {
        description: 'A temporary generation lineage marker that the system creates.',
        assetBacked: false,
        creation: [],
    },
    branchLine: {
        description: 'A temporary generation lineage marker that the system creates.',
        assetBacked: false,
        creation: [],
    },
    shape: {
        description: 'A native rectangle or ellipse drawn by the canvas and stored without an Asset. It has an optional fill, corner radius, border and shadow, and its text is the visible label. It has no title. Use it for a requested geometric shape; a document holds rich-text content.',
        assetBacked: false,
        creation: [{
            tool: 'create_canvas_node',
            kind: 'shape',
        }, {
            tool: 'create_canvas_node',
            kind: 'duplicate',
        }],
        configuration: {
            tool: 'configure_canvas_node',
            schema: object(CANVAS_SHAPE_PATCH_PROPERTIES),
        },
    },
    chart: {
        description: 'An editable native chart with structured data. Use search_chart_catalog to choose a chart template and read its data format. Its definition pins that template and revision. A source may reference another chart on this same canvas.',
        assetBacked: false,
        creation: [{
            tool: 'create_canvas_node',
            kind: 'chart',
        }, {
            tool: 'create_canvas_node',
            kind: 'duplicate',
        }],
        configuration: {
            tool: 'configure_canvas_node',
            schema: object({ chart: chartSpecSchema }, ['chart']),
        },
    },
    composition: {
        description: 'A pinned composition from the authorized registry. Discover its current revision, configuration schema and typed ports before placing it.',
        assetBacked: false,
        creation: [{
            tool: 'create_canvas_node',
            kind: 'composition',
        }, {
            tool: 'create_canvas_node',
            kind: 'duplicate',
        }],
        configuration: {
            tool: 'configure_canvas_node',
            schema: object({ configuration: { type: 'object' } }),
        },
    },
} satisfies Record<CanvasNodeType, Omit<CanvasAgentNodeType, 'type'>>

// The node types a canvas agent can find on the canvas, how each is placed
// and which configuration it accepts. Every stored type has an entry.
export const getCanvasAgentNodeTypes = (): CanvasAgentNodeType[] =>
    CANVAS_NODE_TYPES.map(
        type => structuredClone({
            type,
            ...entries[type],
        }),
    )
