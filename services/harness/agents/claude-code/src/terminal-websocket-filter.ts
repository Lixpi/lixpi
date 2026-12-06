import {
    Transform,
    type TransformCallback,
} from 'node:stream'

const maxFrameBytes = 1_048_576

export const terminalOutput = (): Transform => {
    let buffered: Buffer = Buffer.alloc(0)
    let fragmented: boolean | undefined

    return new Transform({
        transform(
            chunk: Buffer,
            _encoding: BufferEncoding,
            done: TransformCallback,
        ): void {
            try {
                buffered = Buffer.concat([
                    buffered,
                    chunk,
                ])

                while (buffered.length >= 2) {
                    const flags = buffered.readUInt8(0)
                    const second = buffered.readUInt8(1)
                    const opcode = flags & 0x0f
                    const final = (flags & 0x80) !== 0
                    let size = second & 0x7f
                    let header = 2

                    // The private client does not negotiate extensions. Server frames must be unmasked.
                    if (
                        (flags & 0x70) !== 0
                        || (second & 0x80) !== 0
                    )
                        throw new Error('Invalid terminal frame flags')

                    if (size === 126) {
                        if (buffered.length < 4)
                            break

                        size = buffered.readUInt16BE(2)
                        header = 4
                    } else if (size === 127) {
                        if (buffered.length < 10)
                            break

                        const extended = buffered.readBigUInt64BE(2)

                        if (extended > BigInt(maxFrameBytes))
                            throw new Error('Terminal frame too large')

                        size = Number(extended)
                        header = 10
                    }

                    const end = header + size

                    if (buffered.length < end)
                        break

                    let forward: boolean

                    if (
                        opcode === 0x08
                        || opcode === 0x09
                        || opcode === 0x0a
                    ) {
                        if (
                            !final
                            || header !== 2
                        )
                            throw new Error('Invalid control frame')

                        forward = true
                    } else if (opcode === 0x00) {
                        if (fragmented === undefined)
                            throw new Error('Unexpected terminal continuation')

                        forward = fragmented

                        if (final)
                            fragmented = undefined
                    } else if (
                        opcode === 0x01
                        || opcode === 0x02
                    ) {
                        if (fragmented !== undefined)
                            throw new Error('Interleaved terminal messages')

                        // ttyd payloads beginning with "0" are terminal output. Title and preferences
                        // are frontend instructions and do not cross this boundary.
                        forward = opcode === 0x02
                            && size !== 0
                            && buffered.readUInt8(header) === 0x30

                        if (!final)
                            fragmented = forward
                    } else
                        throw new Error('Invalid terminal opcode')

                    if (forward)
                        this.push(
                            buffered.subarray(0, end),
                        )

                    buffered = buffered.subarray(end)
                }

                done()
            } catch (error) {
                done(error instanceof Error ? error : new Error('Invalid terminal output'))
            }
        },
    })
}
