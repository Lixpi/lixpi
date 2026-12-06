import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { terminalOutput } from './terminal-websocket-filter.ts'

const frame = (
    opcode: number,
    value: string,
): Buffer => {
    const bytes = Buffer.from(value)

    return Buffer.concat([
        Buffer.from([
            opcode,
            bytes.length,
        ]),
        bytes,
    ])
}

const relay = async (chunks: readonly Buffer[]): Promise<Buffer> => {
    const output: Buffer[] = []

    for await (const chunk of Readable.from(chunks).pipe(terminalOutput()))
        output.push(chunk)

    return Buffer.concat(output)
}

test('release terminal output and allow ping while swallowing title and preference frames', async () => {
    const output = frame(
        0x82,
        '0ready',
    )
    const title = frame(
        0x82,
        '1ignored',
    )
    const preference = frame(
        0x02,
        '2{',
    )
    const continuation = frame(
        0x80,
        '}',
    )
    const ping = frame(
        0x89,
        'ping',
    )
    const combined = Buffer.concat([
        title,
        output,
        preference,
        ping,
        continuation,
    ])
    assert.deepEqual(
        await relay([
            combined.subarray(0, 1),
            combined.subarray(1, 11),
            combined.subarray(11),
        ]),
        Buffer.concat([
            output,
            ping,
        ]),
    )
})

test('retain binary output across continuation frames', async () => {
    const first = frame(
        0x02,
        '0live',
    )
    const last = frame(
        0x80,
        ' output',
    )
    assert.deepEqual(
        await relay([
            first,
            last,
        ]),
        Buffer.concat([
            first,
            last,
        ]),
    )
})

test('reject invalid extensions and oversized terminal frames', async () => {
    await assert.rejects(
        relay([frame(0xc2, '0compressed')]),
        /frame flags/,
    )
    await assert.rejects(
        relay([Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 16, 0, 1])]),
        /too large/,
    )
})
