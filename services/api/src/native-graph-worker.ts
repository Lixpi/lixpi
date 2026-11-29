import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { isNativeGraphWorkerId } from '@lixpi/constants'
import { err } from '@lixpi/debug-tools'
import { fromSeed } from '@nats-io/nkeys'
import {
    connect,
    nkeyAuthenticator,
} from '@nats-io/transport-node'
import { openConversationGraphWorker } from './llm/agent/conversation-graph-worker.ts'

const stop = new AbortController()
process.once('SIGTERM', () => stop.abort())
process.once('SIGINT', () => stop.abort())

const connectWorker = async (
    servers: string[],
    seed: Uint8Array,
) => {
    for (let attempt = 0; ; attempt++) {
        stop.signal.throwIfAborted()

        try {
            return await connect({
                servers,
                name: 'lixpi-conversation-graph-worker',
                authenticator: nkeyAuthenticator(seed),
                reconnect: false,
                timeout: 1000,
            })
        } catch (error) {
            if (attempt === 29)
                throw error

            await wait(
                1000,
                undefined,
                { signal: stop.signal },
            )
        }
    }
}

try {
    const servers = process.env.NATS_SERVERS?.split(',').map(server => server.trim()).filter(Boolean)
    const instanceId = process.env.NATS_GRAPH_WORKER_INSTANCE_ID
    const publicKey = process.env.NATS_GRAPH_WORKER_PUBLIC_KEY
    const rawSeed = process.env.NATS_GRAPH_WORKER_NKEY_SEED
    const seedFile = process.env.NATS_GRAPH_WORKER_NKEY_SEED_FILE

    if (
        !servers?.length
        || !isNativeGraphWorkerId(instanceId)
        || !publicKey
        || Boolean(rawSeed) === Boolean(seedFile)
    )
        throw new Error('Graph worker requires a broker, instance ID, public key, and one private seed source')

    const seed = new TextEncoder().encode(
        (seedFile ? await readFile(seedFile, 'utf8') : rawSeed!).trim(),
    )
    const identity = fromSeed(
        seed.slice(),
    )

    try {
        if (identity.getPublicKey() !== publicKey)
            throw new Error('Graph worker private seed does not match its enrolled public key')
    } finally {
        identity.clear()
    }

    const connection = await connectWorker(servers, seed)

    try {
        const worker = await openConversationGraphWorker(
            connection,
            instanceId,
            stop.signal,
        )
        process.send?.({ ready: true })
        await worker.closed

        if (!stop.signal.aborted)
            throw new Error('Conversation graph worker transport closed')
    } finally {
        await connection.close()

        if (process.connected)
            process.disconnect?.()
    }
} catch {
    if (!stop.signal.aborted) {
        err('Conversation graph worker stopped before completing its service lifecycle')
        process.exitCode = 1
    }
}
