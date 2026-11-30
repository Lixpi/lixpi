import { err } from '@lixpi/debug-tools'
import NatsService from '@lixpi/nats-service'
import { createAgentBedrockTransport } from './llm/agent/agent-bedrock-transport.ts'
import { openNativeModelWorker } from './llm/agent/native-model-worker.ts'

const stop = new AbortController()
process.once('SIGTERM', () => stop.abort())
process.once('SIGINT', () => stop.abort())

try {
    const servers = process.env.NATS_SERVERS?.split(',').map(server => server.trim()).filter(Boolean)
    const nkeySeed = process.env.NATS_AGENT_WORKER_NKEY_SEED?.trim()
    const concurrency = Number(process.env.AGENT_NATIVE_WORKER_CONCURRENCY)

    if (
        !servers?.length
        || !nkeySeed
        || !Number.isSafeInteger(concurrency)
        || concurrency < 1
    )
        throw new Error('Native model worker requires NATS_SERVERS, NATS_AGENT_WORKER_NKEY_SEED, and positive AGENT_NATIVE_WORKER_CONCURRENCY')

    const transport = createAgentBedrockTransport()
    const nats = await NatsService.init({
        servers,
        nkeySeed,
        userId: 'svc:agent-worker',
        name: 'native-model-worker',
    })

    try {
        const connection = nats.getConnection()

        if (!connection)
            throw new Error('Native model worker NATS connection unavailable')

        await openNativeModelWorker(
            connection,
            transport,
            concurrency,
            stop.signal,
        )

        if (!stop.signal.aborted)
            throw new Error('Native model worker NATS subscription closed')
    } finally {
        await nats.disconnect()
    }
} catch {
    err('Native model worker stopped before completing its service lifecycle')
    process.exitCode = 1
}
