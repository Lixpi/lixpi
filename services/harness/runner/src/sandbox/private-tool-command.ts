import {
    AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES,
    type AgentPrivateSandboxOperation,
} from '@lixpi/constants'

export const privateToolCommand = (operation: AgentPrivateSandboxOperation): {
    command: string[]
    input?: Buffer
} => {
    switch (operation.kind) {
        case 'list':
            return { command: ['-c', 'ls -1 -- /scratch'] }
        case 'read':
            return {
                command: ['-c', 'test ! -L "$1" && test -f "$1" && head -c "$2" -- "$1"', 'read', operation.name, String(AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES)],
            }
        case 'write':
            return {
                command: ['-c', [
                    'set -eu',
                    'name=$1',
                    'length=$2',
                    'test ! -L "$name"',
                    'if [ ! -f "$name" ]; then set -- *; [ "$1" = "*" ] || [ "$#" -lt 64 ]; fi',
                    'umask 077',
                    'tmp=$(mktemp .write-XXXXXX)',
                    'trap \'rm -f -- "$tmp"\' EXIT',
                    'dd bs=1 count="$length" of="$tmp" status=none',
                    'test "$(wc -c < "$tmp")" -eq "$length" || { echo "Private file input was incomplete." >&2; exit 1; }',
                    'mv -f -- "$tmp" "$name"',
                ].join('\n'), 'write', operation.name, String(
                    Buffer.byteLength(operation.text),
                )],
                input: Buffer.from(operation.text),
            }
        case 'script': {
            const pasted = Buffer.from(operation.input)

            return {
                command: ['-c', [
                    'set -eu',
                    'umask 077',
                    'dd bs=1 count="$1" of=input.txt status=none',
                    'test "$(wc -c < input.txt)" -eq "$1" || { echo "Pasted input was incomplete." >&2; exit 1; }',
                    'dd bs=1 count="$2" of=.command status=none',
                    'test "$(wc -c < .command)" -eq "$2" || { echo "Script input was incomplete." >&2; exit 1; }',
                    'exec /bin/sh < .command',
                ].join('\n'), 'script', String(pasted.length), String(
                    Buffer.byteLength(operation.script),
                )],
                input: Buffer.concat([pasted, Buffer.from(operation.script)]),
            }
        }
    }
}
