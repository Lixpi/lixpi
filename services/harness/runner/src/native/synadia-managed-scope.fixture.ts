import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
    mkdtemp,
    rm,
    writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const upstream = '/tmp/source/agents/codex'
const expectedPeer = 'lixpi-synadia-channel-proof'
const host = '127.0.0.1'

if (
    process.env.SYNADIA_SCOPE_PROOF !== expectedPeer
    || process.cwd() !== upstream
)
    throw new Error('Run this fixture only in the isolated upstream proof container')

const { connect } = await import(`${upstream}/node_modules/@nats-io/transport-node/lib/mod.js`)
const { Agents } = await import(`${upstream}/node_modules/@synadia-ai/agents/dist/index.js`)
const { ManagedCodexRuntime } = await import(`${upstream}/src/managed-runtime.ts`)
const { createCodexAgentService } = await import(`${upstream}/src/service.ts`)

const owner = 'synthetic'
const session = 'managed'
const promptSubject = `agents.prompt.codex.${owner}.${session}`
const statusSubject = `agents.status.codex.${owner}.${session}`
const heartbeatSubject = `agents.hb.codex.${owner}.${session}`
const runnerToken = Buffer.from('proof-runner').toString('hex')
const delivery = `conversation.participant.${runnerToken}.73657373696f6e.deliver`

const freePort = async (): Promise<number> => {
    const server = createServer()
    server.listen(0, host)
    await once(server, 'listening')
    const address = server.address()
    assert(typeof address === 'object' && address)
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))

    return address.port
}

const port = await freePort()
const url = `nats://${host}:${port}`
const isolatedSettings = {
    nats: { url },
    agent: {
        owner,
        session,
        subjectToken: 'codex',
        heartbeatIntervalS: 1,
        keepaliveIntervalS: 1,
    },
    codex: {
        mode: 'managed',
        codexBin: process.execPath,
        permissionPolicy: 'reject',
    },
    manager: {
        enabled: false,
        autoExposeCurrentSessions: false,
        autoExposeFutureSessions: false,
        watchMode: 'event-plus-poll',
        watchIntervalMs: 7500,
        staleGraceIntervals: 3,
        exposeEphemeralLoadedSessions: false,
    },
}
const directory = await mkdtemp(
    join(
        tmpdir(),
        'synadia-scope-',
    ),
)
const brokerConfig = join(directory, 'nats.conf')
await writeFile(
    brokerConfig,
    `
        host: "${host}"
        port: ${port}
        accounts: {
        PRODUCT: {
            users: [
                { user: "product-api", password: "proof", permissions: {
                    publish: ["${delivery}"]
                    subscribe: ["_INBOX.proof.product.>"]
                } }
                { user: "product-runner", password: "proof", permissions: {
                    publish: ["conversation.runner.${runnerToken}.register", "conversation.participant.${runnerToken}.*.execution"]
                    subscribe: ["conversation.runner.${runnerToken}.control", "conversation.participant.${runnerToken}.*.deliver", "_INBOX.runner.${runnerToken}.>"]
                    allow_responses: true
                } }
            ]
        }
        MANAGED: {
            users: [
                { user: "channel", password: "proof", permissions: {
                    publish: ["${heartbeatSubject}"]
                    subscribe: ["${promptSubject}", "${statusSubject}", "$SRV.>"]
                    allow_responses: { max: -1, expires: "10s" }
                } }
                { user: "bridge", password: "proof", permissions: {
                    publish: ["${promptSubject}", "$SRV.PING", "$SRV.INFO.agents"]
                    subscribe: ["_INBOX.proof.managed.>", "agents.hb.>"]
                } }
            ]
        }
    }
        `,
)
const broker = spawn(
    '/tmp/tools/nats-server',
    ['-c', brokerConfig],
    { stdio: ['ignore', 'ignore', 'inherit'] },
)
const brokerExited = once(broker, 'exit')
const liveConnections: Array<{ close(): Promise<void> }> = []

const connectAs = async (
    user: string,
    inboxPrefix: string,
) => {
    const connection = await connect({
        servers: url,
        user,
        pass: 'proof',
        inboxPrefix,
        reconnect: false,
        timeout: 200,
    })
    liveConnections.push(connection)

    return connection
}

const runtime = new ManagedCodexRuntime({
    config: isolatedSettings,
    command: process.execPath,
    args: ['scripts/fake-codex-app-server.ts'],
    cwd: upstream,
})
const services: Array<{ stop(): Promise<void> }> = []

try {
    const productApi = await (async () => {
        for (let attempt = 0; attempt < 20; attempt++) {
            try {
                return await connectAs('product-api', '_INBOX.proof.product')
            } catch {
                await delay(50)
            }
        }

        throw new Error('Disposable broker did not become ready')
    })()
    const scopedRunner = await connectAs('product-runner', `_INBOX.runner.${runnerToken}`)
    const hostConnection = await connectAs('channel', '_INBOX.proof.host')
    const bridgeConnection = await connectAs('bridge', '_INBOX.proof.managed')

    scopedRunner.subscribe(
        delivery,
        {
            callback: (error: unknown, message: { respond: (data: Uint8Array) => boolean }) => {
                if (!error)
                    message.respond(
                        new TextEncoder().encode('offered'),
                    )
            },
        },
    )
    await scopedRunner.flush()
    const accepted = await productApi.request(
        delivery,
        '{}',
        { timeout: 1000 },
    )
    assert.equal(
        accepted.string(),
        'offered',
    )

    const deniedSubjects: string[] = []
    const watchDenied = async (): Promise<void> => {
        for await (const event of scopedRunner.status())
            if (event.type === 'error')
                deniedSubjects.push(
                    String(event.error),
                )
    }
    void watchDenied()

    const blockedService = createCodexAgentService({
        nc: scopedRunner,
        config: isolatedSettings,
        version: '0.1.0',
        client: runtime,
    })
    services.push(blockedService)
    await blockedService.start().catch(() => undefined)

    for (
        let attempt = 0;
        attempt < 20
        && !deniedSubjects.join('\n').includes(promptSubject);
        attempt++
    )
        await delay(25)

    assert.match(
        deniedSubjects.join('\n'),
        /permission/iu,
    )
    assert(
        deniedSubjects.some(error => error.includes(promptSubject)),
    )
    assert(
        deniedSubjects.some(error => error.includes('$SRV.')),
    )
    await assert.rejects(
        productApi.request(
            promptSubject,
            '{}',
            { timeout: 200 },
        ),
        /permission/iu,
    )

    const service = createCodexAgentService({
        nc: hostConnection,
        config: isolatedSettings,
        version: '0.1.0',
        client: runtime,
    })
    services.push(service)
    await runtime.start()
    await service.start()

    const agents = new Agents({ nc: bridgeConnection })
    const [agent, extra] = await agents.discover({ timeoutMs: 1000 })
    assert(agent && !extra)
    assert.equal(agent.promptSubject, promptSubject)
    await assert.rejects(
        bridgeConnection.request(
            delivery,
            '{}',
            { timeout: 200 },
        ),
        /permission/iu,
    )
    const prompt = 'synthetic scope check'
    const chunks: string[] = []

    for await (const message of await agent.prompt(prompt))
        if (message.type === 'response')
            chunks.push(message.text)

    assert.equal(
        chunks.join(''),
        `fake Codex response to ${prompt}`,
    )
    process.stdout.write('The managed channel streamed in its private account. Product delivery remained available on its own subject.\n')
} finally {
    for (const service of services)
        await service.stop().catch(() => undefined)

    await runtime.close()

    for (const connection of liveConnections)
        await connection.close()

    broker.kill()
    await brokerExited
    await rm(
        directory,
        {
            recursive: true,
            force: true,
        },
    )
}
