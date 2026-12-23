import {
    type CanvasNodeType,
    type CanvasShapeBorder,
    type CanvasShapeBorderStyle,
    type CanvasShapeKind,
    type CanvasShapeShadow,
    type CanvasShapeStyle,
    type ShapeCanvasNode,
} from './types.ts'

// Every node type a workspace canvas stores. The API, the browser registry and
// the agent node catalog read this list, so a new type is added once here.
export const CANVAS_NODE_TYPES = [
    'document',
    'mediaDocument',
    'image',
    'video',
    'audio',
    'operationStatus',
    'branchOrigin',
    'branchFork',
    'branchLine',
    'capabilityArtifact',
    'shape',
    'composition',
    'chart',
] as const satisfies readonly CanvasNodeType[]

export const isCanvasNodeType = (value: unknown): value is CanvasNodeType => typeof value === 'string' && CANVAS_NODE_TYPES.some(
    type => type === value,
)

export const CANVAS_SHAPE_KINDS = [
    'rectangle',
    'ellipse',
] as const satisfies readonly CanvasShapeKind[]

export const CANVAS_SHAPE_BORDER_STYLES = [
    'solid',
    'dashed',
    'dotted',
] as const satisfies readonly CanvasShapeBorderStyle[]

// Bounds in world pixels. They keep stored values renderable without limiting
// ordinary layouts.
export const CANVAS_SHAPE_LIMITS = {
    radius: 10000,
    borderWidth: 64,
    shadowOffset: 512,
    shadowBlur: 512,
    shadowSpread: 512,
    textLength: 4000,
} as const

export type CanvasShapeConfiguration = Pick<ShapeCanvasNode, 'shape' | 'style' | 'text' | 'textColor'>

const invalid = (): never => {
    throw new Error('INVALID_CANVAS_SHAPE')
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// Colors are stored as hex so every renderer, theme and stored copy reads the
// same value, and no stored value can reach a CSS function such as url().
export const isCanvasHexColor = (value: unknown): value is string =>
    typeof value === 'string' && /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)

const onlyKeys = (
    value: Record<string, unknown>,
    keys: readonly string[],
): void => {
    if (Object.keys(value).some(key => !keys.includes(key)))
        invalid()
}

const readNumber = (
    value: unknown,
    minimum: number,
    maximum: number,
): number => {
    if (
        typeof value !== 'number'
        || !Number.isFinite(value)
        || value < minimum
        || value > maximum
    )
        invalid()

    return value as number
}

const readColor = (value: unknown): string => (isCanvasHexColor(value) ? value : invalid())

const readBorder = (value: unknown): CanvasShapeBorder => {
    if (!isRecord(value))
        invalid()

    const border = value as Record<string, unknown>
    onlyKeys(border, ['width', 'style', 'color'])

    if (!CANVAS_SHAPE_BORDER_STYLES.some(style => style === border.style))
        invalid()

    return {
        width: readNumber(
            border.width,
            0,
            CANVAS_SHAPE_LIMITS.borderWidth,
        ),
        style: border.style as CanvasShapeBorderStyle,
        color: readColor(border.color),
    }
}

const readShadow = (value: unknown): CanvasShapeShadow => {
    if (!isRecord(value))
        invalid()

    const shadow = value as Record<string, unknown>
    onlyKeys(shadow, ['offsetX', 'offsetY', 'blur', 'spread', 'color'])

    return {
        offsetX: readNumber(
            shadow.offsetX,
            -CANVAS_SHAPE_LIMITS.shadowOffset,
            CANVAS_SHAPE_LIMITS.shadowOffset,
        ),
        offsetY: readNumber(
            shadow.offsetY,
            -CANVAS_SHAPE_LIMITS.shadowOffset,
            CANVAS_SHAPE_LIMITS.shadowOffset,
        ),
        blur: readNumber(
            shadow.blur,
            0,
            CANVAS_SHAPE_LIMITS.shadowBlur,
        ),
        spread: readNumber(
            shadow.spread,
            -CANVAS_SHAPE_LIMITS.shadowSpread,
            CANVAS_SHAPE_LIMITS.shadowSpread,
        ),
        color: readColor(shadow.color),
    }
}

export const readCanvasShapeStyle = (value: unknown): CanvasShapeStyle => {
    if (!isRecord(value))
        invalid()

    const source = value as Record<string, unknown>
    onlyKeys(source, ['fill', 'radius', 'border', 'shadow'])
    const style: CanvasShapeStyle = {}

    if (source.fill !== undefined)
        style.fill = source.fill === null ? null : readColor(source.fill)

    if (source.radius !== undefined)
        style.radius = readNumber(
            source.radius,
            0,
            CANVAS_SHAPE_LIMITS.radius,
        )

    if (source.border !== undefined)
        style.border = source.border === null ? null : readBorder(source.border)

    if (source.shadow !== undefined)
        style.shadow = source.shadow === null ? null : readShadow(source.shadow)

    return style
}

const readText = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || value.length > CANVAS_SHAPE_LIMITS.textLength
    )
        invalid()

    return value as string
}

// Returns a normalized copy of a shape's configuration, or throws
// INVALID_CANVAS_SHAPE when a field is missing, unknown or out of bounds.
export const readCanvasShapeConfiguration = (value: unknown): CanvasShapeConfiguration => {
    if (!isRecord(value))
        invalid()

    const source = value as Record<string, unknown>

    if (!CANVAS_SHAPE_KINDS.some(shape => shape === source.shape))
        invalid()

    return {
        shape: source.shape as CanvasShapeKind,
        style: source.style === undefined ? {} : readCanvasShapeStyle(source.style),
        ...(source.text === undefined ? {} : { text: readText(source.text) }),
        ...(source.textColor === undefined ? {} : { textColor: readColor(source.textColor) }),
    }
}
