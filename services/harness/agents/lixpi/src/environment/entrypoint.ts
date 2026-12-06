import { err as debugError } from '@lixpi/debug-tools'
import process from 'node:process'

// Check the container environment before importing graph libraries, which may
// initialize their own process variables during import.
const permittedVariables = new Set([
    'AGENT_TURN_TIMING_DEBUG',
    'HOME',
    'HOSTNAME',
    'LIXPI_AGENT_ENVIRONMENT_CAPACITY',
    'LIXPI_AGENT_ENVIRONMENT_LEASE_FILE',
    'LIXPI_AGENT_ENVIRONMENT_PARTICIPANT_KEY',
    'LIXPI_AGENT_ENVIRONMENT_SOCKET',
    'NODE_VERSION',
    'PATH',
    'TERM',
    'YARN_VERSION',
])

export const assertCredentialFreeEnvironment = (environment: NodeJS.ProcessEnv): void => {
    const unexpected = Object.keys(environment).filter(name => !permittedVariables.has(name))
        .sort()

    if (unexpected.length)
        throw new Error(`AGENT_ENVIRONMENT_VARIABLES_REFUSED: ${unexpected.join(', ')}`)
}

if (import.meta.main) {
    try {
        assertCredentialFreeEnvironment(process.env)

        if (process.getuid?.() === 0)
            throw new Error('AGENT_ENVIRONMENT_ROOT_REFUSED')

        const { runAgentEnvironment } = await import('./server.ts')
        await runAgentEnvironment()
    } catch (error) {
        debugError('[AgentEnvironment] Stopped', { message: error instanceof Error ? error.message.slice(0, 400) : 'Unknown error' })
        process.exitCode = 1
    }
}
