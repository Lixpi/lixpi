import {
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    expect,
    it,
} from 'vitest'
import {
    createAgentGraphNonce,
    decodeAgentGraphFrame,
    encodeAgentGraphFrame,
    GraphFrameReader,
    isAgentRouteModelId,
    publishGraphFrame,
} from './wire.ts'

it('validates plain UTF-8 graph frames by byte length and decodes exactly the supplied view', async () => {
    const value = {
        text: 'É 🤖 "lc": 1',
        nested: [{
            lc: '2',
            type: 'constructor',
        }, [true, null]],
    }
    const bytes = await encodeAgentGraphFrame(value, 512)
    const padded = new Uint8Array(bytes.length + 4)
    padded.set(bytes, 2)
    const frame = padded.subarray(2, -2)

    await expect(decodeAgentGraphFrame(frame, bytes.length)).resolves.toEqual(value)
    await expect(decodeAgentGraphFrame(frame, bytes.length - 1)).rejects.toThrow('CONVERSATION_GRAPH_PAYLOAD_LIMIT')
})

it('keeps checkpoint revival for nested messages, undefined, and typed values', async () => {
    const date = new Date('2026-12-05T00:00:00.000Z')
    const message = new HumanMessage('hello')
    const nested = [{
        message,
        absent: undefined,
        date,
        map: new Map([['text', 'ok']]),
    }]
    const bytes = await encodeAgentGraphFrame({ nested }, 2048)
    const frame = await decodeAgentGraphFrame(bytes, 2048)

    expect(frame.nested).toEqual([{
        message,
        absent: undefined,
        date: date.toISOString(),
        map: new Map([['text', 'ok']]),
    }])
    expect((frame.nested as typeof nested)[0]?.message).toBeInstanceOf(HumanMessage)
})

it.each([
    ['{"value":[{"__proto__":{"inherited":true}}]}', 'CONVERSATION_GRAPH_PAYLOAD_INVALID'],
    ['{"value":[{"lc":1,"type":"constructor","id":["other","messages","HumanMessage"]}]}', 'CONVERSATION_GRAPH_CONSTRUCTOR_UNSUPPORTED'],
    [`{"value":${'['.repeat(97)}null${']'.repeat(97)}}`, 'CONVERSATION_GRAPH_PAYLOAD_DEPTH'],
])('keeps structural validation before reviving graph frames', async (json, reason) => void (await expect(decodeAgentGraphFrame(Buffer.from(json), 2048)).rejects.toThrow(reason)))

it('accepts only endpoint ids that the route serves for the selected model', () => {
    expect(isAgentRouteModelId('bedrock', 'claude-sonnet-5', 'us.anthropic.claude-sonnet-5')).toBe(true)
    expect(isAgentRouteModelId('bedrock', 'gpt-5.6-luna', 'us.openai.gpt-5.6-luna')).toBe(false)
    expect(isAgentRouteModelId('openai', 'gpt-5.6-luna', 'gpt-5.6-luna')).toBe(true)
    expect(isAgentRouteModelId('openai', 'gpt-5.6-luna', 'gpt-5.6-terra')).toBe(false)
    expect(isAgentRouteModelId('openai', 'gpt-5.6-luna', 'us.openai.gpt-5.6-luna')).toBe(false)
    expect(isAgentRouteModelId('openai-bedrock', 'gpt-5.6-luna', 'us.openai.gpt-5.6-luna')).toBe(true)
    expect(isAgentRouteModelId('openai-bedrock', 'gpt-5.6-luna', 'global.openai.gpt-5.6-luna')).toBe(true)
    expect(isAgentRouteModelId('openai-bedrock', 'gpt-5.6-luna', 'openai.gpt-5.6-luna')).toBe(false)
    expect(isAgentRouteModelId('openai-bedrock', 'gpt-5.6-luna', 'us.openai.gpt-5.6-sol')).toBe(false)
    expect(isAgentRouteModelId('openai-bedrock', 'gpt-5.6-luna', 'us.anthropic.claude-sonnet-5')).toBe(false)
    expect(isAgentRouteModelId('openai', 'GPT/../x', 'GPT/../x')).toBe(false)
})

it('reassembles a media frame above the old limit without exceeding the broker limit', async () => {
    const payloadLimit = 1024 * 1024
    const parts: Array<Pick<Msg, 'data' | 'headers'>> = []
    const broker = {
        info: { max_payload: payloadLimit },
        publish: (_subject: string, data: Uint8Array, options: { headers: Msg['headers'] }) => void parts.push({
            data,
            headers: options.headers,
        }),
    } as unknown as NatsConnection
    const nonce = createAgentGraphNonce()
    const media = Buffer.alloc(18_000_000, 23).toString('base64')

    await publishGraphFrame(broker, 'attempt.response', {
        kind: 'ok',
        nonce,
        sequence: 1,
        value: media,
    })
    expect(parts.length).toBeGreaterThan(16)
    expect(parts.every(part => part.data.length < payloadLimit && part.headers)).toBe(true)

    const reader = new GraphFrameReader(nonce)
    let complete: Record<string, unknown> | undefined

    for (const part of parts)
        complete = await reader.read(part)

    expect(complete?.kind).toBe('ok')
    expect(complete?.value === media).toBe(true)
    reader.close()
    await expect(reader.read(parts[0]!)).resolves.toBeUndefined()
})
import { HumanMessage } from '@langchain/core/messages'
