import { createHash } from 'node:crypto'
import {
    type BaseMessage,
} from '@langchain/core/messages'

const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value))
        return value.map(canonicalize)

    if (
        value
        && typeof value === 'object'
    )
        return Object.fromEntries(
            Object.keys(value)
                .sort().map(key => [key, canonicalize((value as Record<string, unknown>)[key])]),
        )

    return value
}

// The receipt key of one provider request. The same request for the same
// messages reuses its receipt, so a recovered run never pays for it twice.
export const modelRequestKey = (
    request: unknown,
    messages: BaseMessage[],
): string =>
    createHash('sha256').update(
        JSON.stringify(
            canonicalize({
                request,
                messageIds: messages.map(message => message.id ?? null),
            }),
        ),
    ).digest('hex')

// Provider tool APIs require an object at the root of a tool's input schema.
// Branch constraints at the root move under a condition that every object
// meets, so the same objects remain valid.
export const objectRootSchema = <T extends object>(schema: T): T => {
    if (!['oneOf', 'allOf', 'anyOf'].some(keyword => Object.hasOwn(schema, keyword)))
        return schema

    const root: Record<string, unknown> = { ...schema }
    const constraints: Record<string, unknown> = {}

    for (const keyword of ['oneOf', 'allOf', 'anyOf', 'if', 'then', 'else']) {
        if (Object.hasOwn(root, keyword)) {
            constraints[keyword] = root[keyword]
            delete root[keyword]
        }
    }

    return {
        ...root,
        if: { type: 'object' },
        then: constraints,
    } as T
}

// Some models accept a tool schema only when every object forbids unknown properties.
export const assertClosedSchema = (value: unknown): void => {
    if (
        !value
        || typeof value !== 'object'
    )
        return

    if (Array.isArray(value)) {
        for (const child of value)
            assertClosedSchema(child)

        return
    }

    const schema = value as Record<string, unknown>

    if (
        schema.type === 'object'
        && schema.additionalProperties !== false
    )
        throw new Error('AGENT_MODEL_CLOSED_TOOL_SCHEMA_REQUIRED')

    for (const child of Object.values(schema))
        assertClosedSchema(child)
}
