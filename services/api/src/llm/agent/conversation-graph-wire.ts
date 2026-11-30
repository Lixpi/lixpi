import { MemorySaver } from '@langchain/langgraph-checkpoint'

const serializer = new MemorySaver().serde
const messageConstructors = new Set([
    'AIMessage',
    'AIMessageChunk',
    'ChatMessage',
    'ChatMessageChunk',
    'FunctionMessage',
    'FunctionMessageChunk',
    'HumanMessage',
    'HumanMessageChunk',
    'RemoveMessage',
    'SystemMessage',
    'SystemMessageChunk',
    'ToolMessage',
    'ToolMessageChunk',
])

const assertSerializableGraphData = (data: Uint8Array): void => {
    const pending: Array<{
        value: unknown
        depth: number
    }> = [{
        value: JSON.parse(
            Buffer.from(data).toString('utf8'),
        ),
        depth: 0,
    }]

    while (pending.length) {
        const {
            value,
            depth,
        } = pending.pop()!

        if (depth > 96)
            throw new Error('CONVERSATION_GRAPH_PAYLOAD_DEPTH')

        if (
            !value
            || typeof value !== 'object'
        )
            continue

        if (Array.isArray(value)) {
            for (const item of value)
                pending.push({
                    value: item,
                    depth: depth + 1,
                })

            continue
        }

        const object = value as Record<string, unknown>

        if (Object.hasOwn(object, '__proto__'))
            throw new Error('CONVERSATION_GRAPH_PAYLOAD_INVALID')

        if (
            object.lc === 1
            && (object.type !== 'constructor' || !Array.isArray(object.id) || object.id.length !== 3 || object.id[0] !== 'langchain_core' || object.id[1] !== 'messages' || !messageConstructors.has(object.id[2]))
        )
            throw new Error('CONVERSATION_GRAPH_CONSTRUCTOR_UNSUPPORTED')

        for (const property of Object.values(object))
            pending.push({
                value: property,
                depth: depth + 1,
            })
    }
}

export const encodeConversationGraphFrame = async (
    value: object,
    limit: number,
): Promise<Uint8Array> => {
    const [type, bytes] = await serializer.dumpsTyped(value)

    if (
        type !== 'json'
        || !bytes.length
        || bytes.length > limit
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_LIMIT')

    return bytes
}

export const decodeConversationGraphFrame = async (
    bytes: Uint8Array,
    limit: number,
): Promise<Record<string, unknown>> => {
    if (
        !bytes.length
        || bytes.length > limit
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_LIMIT')

    assertSerializableGraphData(bytes)
    const value = await serializer.loadsTyped('json', bytes)

    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_INVALID')

    return value as Record<string, unknown>
}

export const validConversationGraphNonce = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{48}$/u.test(value)
