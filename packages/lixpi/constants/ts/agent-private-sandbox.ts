export const AGENT_PRIVATE_SANDBOX_FILE_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$'
export const AGENT_PRIVATE_SANDBOX_INPUT_BYTES = 65_536
export const AGENT_PRIVATE_SANDBOX_SCRIPT_BYTES = 16_384
export const AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES = 32_768
export const AGENT_PRIVATE_SANDBOX_NO_BILLING = 'private-sandbox'
export const AGENT_PRIVATE_SANDBOX_EXECUTION_MS = 10_000

export type AgentPrivateSandboxOperation =
    | { kind: 'list' }
    | {
        kind: 'read'
        name: string
    }
    | {
        kind: 'write'
        name: string
        text: string
    }
    | {
        kind: 'script'
        script: string
        input: string
    }

export type AgentPrivateSandboxResult = {
    text: string
    exitCode: number
}

const fileName = new RegExp(AGENT_PRIVATE_SANDBOX_FILE_PATTERN)
const bytes = new TextEncoder()
const limited = (
    value: unknown,
    limit: number,
): value is string => typeof value === 'string' && bytes.encode(value).length <= limit

export const agentPrivateSandboxOperation = (value: unknown): AgentPrivateSandboxOperation | undefined => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return undefined

    const entry = value as Record<string, unknown>
    const fields = Object.keys(entry).length

    switch (entry.kind) {
        case 'list':
            return fields === 1 ? { kind: 'list' } : undefined
        case 'read':
        case 'write': {
            const {
                kind,
                name,
                text,
            } = entry

            if (
                typeof name !== 'string'
                || !fileName.test(name)
            )
                return undefined

            if (kind === 'read')
                return fields === 2 ? {
                    kind,
                    name,
                } : undefined

            return fields === 3
                && limited(text, AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES)
                ? {
                    kind,
                    name,
                    text,
                }
                : undefined
        }
        case 'script': {
            const {
                script,
                input,
            } = entry

            return fields === 3
                && limited(script, AGENT_PRIVATE_SANDBOX_SCRIPT_BYTES)
                && script.length > 0
                && limited(input, AGENT_PRIVATE_SANDBOX_INPUT_BYTES)
                ? {
                    kind: 'script',
                    script,
                    input,
                }
                : undefined
        }
    }
}
