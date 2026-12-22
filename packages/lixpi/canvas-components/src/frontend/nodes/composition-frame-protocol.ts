// The contract between a host page and a sandboxed composition interface. The
// guest SDK is bundled into immutable author artifacts, so this version changes
// independently of an entry revision.
export const COMPOSITION_FRAME_PROTOCOL = 'lixpi.composition-frame'

export const COMPOSITION_FRAME_VERSIONS: readonly number[] = [1]

// Capabilities are plain strings so a manifest, a grant and a guest request can
// be compared exactly: `state`, `output:<port ID>` and `operation:<name>`.
export type CompositionFrameCapability = 'state' | `output:${string}` | `operation:${string}`

export type CompositionFrameHello = {
    protocol: typeof COMPOSITION_FRAME_PROTOCOL
    type: 'hello'
    versions: number[]
    capabilities: string[]
}

export type CompositionFrameWelcome = {
    protocol: typeof COMPOSITION_FRAME_PROTOCOL
    type: 'welcome'
    version: number
    session: string
    capabilities: string[]
    inputs: Record<string, unknown>
    configuration: Record<string, unknown>
    state: unknown
    // Tells the interface it is showing example data.
    fixture: boolean
}

type Envelope = {
    session: string
    sequence: number
}

export type CompositionHostMessage = Envelope & (
    | {
        type: 'input'
        portId: string
        value: unknown
    }
    | {
        type: 'configuration'
        value: Record<string, unknown>
    }
    | {
        type: 'result'
        requestId: string
        ok: true
        value: unknown
    }
    | {
        type: 'result'
        requestId: string
        ok: false
        error: string
    }
    | { type: 'ping' }
    | { type: 'dispose' }
)

export type CompositionGuestMessage = Envelope & (
    | { type: 'ready' }
    | { type: 'pong' }
    | {
        type: 'state'
        value: unknown
    }
    | {
        type: 'resize'
        height: number
    }
    | {
        type: 'output'
        portId: string
        value: unknown
    }
    | {
        type: 'operation'
        requestId: string
        operation: string
        input: unknown
    }
    | {
        type: 'error'
        message: string
    }
)

const maxDepth = 32

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    Object.prototype.toString.call(value) === '[object Object]'

// Structured clone can carry blobs, buffers, cycles and very large sparse
// arrays. Accept JSON data only and stop counting as soon as it is too large.
export const isBoundedJson = (
    value: unknown,
    maxSize: number,
): boolean => {
    let size = 0

    const visit = (
        item: unknown,
        depth: number,
    ): boolean => {
        size += 8

        if (
            depth > maxDepth
            || size > maxSize
        )
            return false

        if (
            item === null
            || typeof item === 'boolean'
        )
            return true

        if (typeof item === 'number')
            return Number.isFinite(item)

        if (typeof item === 'string') {
            size += item.length * 2

            return size <= maxSize
        }

        if (Array.isArray(item)) {
            if (item.length * 8 > maxSize)
                return false

            for (const entry of item)
                if (!visit(entry, depth + 1))
                    return false

            return true
        }

        if (!isRecord(item))
            return false

        for (const key of Object.keys(item)) {
            size += key.length * 2

            if (
                key === '__proto__'
                || !visit(item[key], depth + 1)
            )
                return false
        }

        return true
    }

    return visit(value, 0)
}

const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256

const exactKeys = (
    value: Record<string, unknown>,
    keys: readonly string[],
): boolean => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

export const parseCompositionFrameHello = (value: unknown): CompositionFrameHello | null => {
    if (
        !isRecord(value)
        || !exactKeys(value, ['protocol', 'type', 'versions', 'capabilities'])
        || value.protocol !== COMPOSITION_FRAME_PROTOCOL
        || value.type !== 'hello'
    )
        return null

    if (
        !Array.isArray(value.versions)
        || value.versions.length > 32
        || !value.versions.every(version => Number.isSafeInteger(version))
        || !Array.isArray(value.capabilities)
        || value.capabilities.length > 256
        || !value.capabilities.every(identifier)
    )
        return null

    return value as CompositionFrameHello
}

const guestFields: Record<CompositionGuestMessage['type'], readonly string[]> = {
    ready: [],
    pong: [],
    state: ['value'],
    resize: ['height'],
    output: ['portId', 'value'],
    operation: ['requestId', 'operation', 'input'],
    error: ['message'],
}

export const parseCompositionGuestMessage = (
    value: unknown,
    maxSize: number,
): CompositionGuestMessage | null => {
    if (
        !isRecord(value)
        || typeof value.type !== 'string'
        || !Object.hasOwn(guestFields, value.type)
        || typeof value.session !== 'string'
        || !Number.isSafeInteger(value.sequence)
        || !isBoundedJson(value, maxSize)
    )
        return null

    const fields = guestFields[value.type as CompositionGuestMessage['type']]

    if (!exactKeys(value, ['type', 'session', 'sequence', ...fields]))
        return null

    if (
        value.type === 'resize'
        && (typeof value.height !== 'number' || value.height < 0)
    )
        return null

    if (
        value.type === 'error'
        && typeof value.message !== 'string'
    )
        return null

    for (const field of ['portId', 'requestId', 'operation'])
        if (
            fields.includes(field)
            && !identifier(value[field])
        )
            return null

    return value as CompositionGuestMessage
}
