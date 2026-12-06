import {
    chmodSync,
    closeSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    rmSync,
} from 'node:fs'
import {
    createConnection,
    createServer,
    type Server,
    type Socket,
} from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
    AIMessage,
    HumanMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import {
    MemorySaver,
    type CheckpointTuple,
} from '@langchain/langgraph-checkpoint'
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
    type AgentInputManifest,
} from '../wire.ts'
import { openAgentEnvironment } from './client.ts'
import { assertCredentialFreeEnvironment } from './entrypoint.ts'
import {
    AGENT_ENVIRONMENT_PROTOCOL_VERSION,
    AgentEnvironmentChannel,
} from './protocol.ts'
import { AgentEnvironmentServer } from './server.ts'

vi.setConfig({ testTimeout: 60_000 })

// =============================================================================
// FIXTURES
// =============================================================================

const sharedEnvironment = {
    isolation: 'shared',
    participantKey: 'a'.repeat(64),
} as const

const manifest = (thread: string): AgentGraphManifest => ({
    kind: 'agent',
    environment: sharedEnvironment,
    checkpointThreadId: thread,
    systemPrompt: '',
    pinnedContext: '',
    multiStep: false,
    maxGraphSteps: 20,
    tools: [],
    model: {
        route: 'test-route',
        maxTokens: 1024,
        profile: {
            model: 'test-model',
            modelVersion: 'test-model',
            contextWindow: 16_384,
            maxCompletionSize: 1024,
            inferenceProviderCalledByThePlatform: 'local',
            inferenceCapabilities: {
                thinkingMode: 'none',
                requiresAutoToolChoiceWithThinking: false,
                supportsTemperature: true,
                supportsSystemPrompt: true,
                requiresClosedJsonSchema: false,
                supportedInputKinds: [],
            },
        },
    },
})

const inputManifest = (answer?: AgentInputManifest['answer']): AgentInputManifest => ({
    kind: 'input',
    environment: sharedEnvironment,
    checkpointThreadId: 'input-thread',
    question: 'Which folder?',
    ...(answer && { answer }),
})

// The runner side of an invocation. It keeps checkpoints in memory and answers
// the model step itself, so no provider request is ever made.
class TrustedAuthority {
    readonly operations: string[] = []
    private readonly saver = new MemorySaver()

    constructor(private readonly reply: (messages: BaseMessage[]) => Promise<BaseMessage> = async () => new AIMessage('Done.')) {}

    readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        this.operations.push(callback.operation)

        switch (callback.operation) {
            case 'assert-current':
            case 'before-model':
            case 'before-tool':
            case 'consume-tool-budget':
                return undefined as T
            case 'authorize-tool':
                return true as T
            case 'authorize-tool-list':
                return callback.names as T
            case 'seed':
                return [new HumanMessage('Say hello.')] as T
            case 'scratch-list':
                return [] as T
            case 'checkpoint-read':
                return (await this.saver.getTuple(callback.config)) as T
            case 'checkpoint-list': {
                const tuples: CheckpointTuple[] = []

                for await (const tuple of this.saver.list(callback.config, callback.options))
                    tuples.push(tuple)

                return tuples as T
            }
            case 'checkpoint-put':
                return (await this.saver.put(
                    callback.config,
                    callback.checkpoint,
                    callback.metadata,
                    callback.versions,
                )) as T
            case 'checkpoint-writes':
                await this.saver.putWrites(
                    callback.config,
                    callback.writes,
                    callback.taskId,
                )

                return undefined as T
            case 'invoke-model':
                return (await this.reply(callback.messages)) as T
            default:
                throw new Error(`Unexpected callback ${callback.operation}`)
        }
    }
}

const directories: string[] = []
const servers: Array<{
    stop: AbortController
    server?: AgentEnvironmentServer
}> = []

const socketPath = (): string => {
    const directory = mkdtempSync(join(tmpdir(), 'lixpi-env-'))
    directories.push(directory)

    return join(directory, 'environment.sock')
}

const openServer = async (
    path: string,
    capacity = 2,
    drainMs = 200,
): Promise<{
    stop: AbortController
    server: AgentEnvironmentServer
}> => {
    const owned: (typeof servers)[number] = { stop: new AbortController() }
    servers.push(owned)
    owned.server = await AgentEnvironmentServer.open({
        socketPath: path,
        capacity,
        stop: owned.stop.signal,
        drainMs,
    })

    return {
        stop: owned.stop,
        server: owned.server,
    }
}

afterEach(async () => {
    for (const owned of servers.splice(0)) {
        owned.stop.abort()
        await owned.server?.closed
    }

    for (const directory of directories.splice(0))
        rmSync(
            directory,
            {
                recursive: true,
                force: true,
            },
        )
})

const lastText = (messages: BaseMessage[]): string => messages.at(-1)?.text ?? ''

// Writes one raw frame the way the protocol does, for tests that act as a
// misbehaving peer.
const rawConnection = async (path: string): Promise<Socket> => {
    const socket = createConnection(path)
    await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve())
        socket.once('error', reject)
    })

    return socket
}

const closedSocket = async (socket: Socket): Promise<void> => {
    if (!socket.destroyed)
        await new Promise<void>(resolve => socket.once('close', () => resolve()))
}

// =============================================================================
// REAL ENVIRONMENT
// =============================================================================

describe('Lixpi agent environment over a Unix socket', () => {
    it('runs two graph invocations at the same time on warm isolates', async () => {
        const path = socketPath()
        const { server } = await openServer(path)
        const stop = new AbortController()
        const environment = openAgentEnvironment(path, stop.signal)
        await environment.ready
        const bothAsked = Promise.withResolvers<void>()
        let asked = 0
        const authority = (name: string) => new TrustedAuthority(async () => {
            asked++

            if (asked === 2)
                bothAsked.resolve()

            // Each model step waits until the other graph is also waiting, so
            // the two invocations are provably running at once.
            await bothAsked.promise

            return new AIMessage(`Hello from ${name}.`)
        })
        const first = authority('first')
        const second = authority('second')

        const [one, two] = await Promise.all([
            environment.graph(manifest('thread-one'), first.call, new AbortController().signal),
            environment.graph(manifest('thread-two'), second.call, new AbortController().signal),
        ])

        expect(lastText(one)).toBe('Hello from first.')
        expect(lastText(two)).toBe('Hello from second.')
        expect(first.operations).toContain('checkpoint-put')
        expect(first.operations.filter(operation => operation === 'invoke-model')).toHaveLength(1)
        await vi.waitFor(() => expect(server.status().active).toBe(0))
        expect(lstatSync(path).mode & 0o777).toBe(0o600)
    })

    it('runs the input graph in the environment and resumes it with the answer', async () => {
        const path = socketPath()
        await openServer(path)
        const environment = openAgentEnvironment(path, new AbortController().signal)
        const authority = new TrustedAuthority()
        await environment.ready

        const asked = await environment.input(inputManifest(), authority.call, new AbortController().signal)

        expect(asked.interruptId).toEqual(expect.any(String))
        await expect(environment.input(
            inputManifest({
                interruptId: asked.interruptId!,
                text: 'docs',
            }),
            authority.call,
            new AbortController().signal,
        )).resolves.toEqual({ answer: 'docs' })
        expect(new Set(authority.operations)).toEqual(new Set([
            'checkpoint-read',
            'checkpoint-put',
            'checkpoint-writes',
        ]))
    })

    it('returns the exact error a failing callback threw', async () => {
        const path = socketPath()
        await openServer(path)
        const environment = openAgentEnvironment(path, new AbortController().signal)
        const refusal = new Error('Model receipt refused')

        await expect(environment.graph(
            manifest('thread-failing'),
            new TrustedAuthority(async () => {
                throw refusal
            }).call,
            new AbortController().signal,
        )).rejects.toBe(refusal)
    })

    it('cancels one blocked invocation without disturbing the other', async () => {
        const path = socketPath()
        const { server } = await openServer(path)
        const environment = openAgentEnvironment(path, new AbortController().signal)
        const blocked = Promise.withResolvers<void>()
        const cancel = new AbortController()
        // The authority never answers this model step.
        const stuck = environment.graph(
            manifest('thread-stuck'),
            new TrustedAuthority(async () => {
                blocked.resolve()

                return await new Promise<BaseMessage>(() => undefined)
            }).call,
            cancel.signal,
        )
        await blocked.promise
        const sibling = environment.graph(
            manifest('thread-sibling'),
            new TrustedAuthority().call,
            new AbortController().signal,
        )
        const reason = new Error('Turn cancelled')
        cancel.abort(reason)
        const [stopped, finished] = await Promise.allSettled([stuck, sibling])

        expect(stopped).toEqual({
            status: 'rejected',
            reason,
        })
        expect(finished.status === 'fulfilled' && lastText(finished.value)).toBe('Done.')
        await vi.waitFor(() => expect(server.status().active).toBe(0))
    })

    it('reaps only the invocation whose connection closed', async () => {
        const path = socketPath()
        const { server } = await openServer(path)
        const environment = openAgentEnvironment(path, new AbortController().signal)
        const socket = await rawConnection(path)
        const callbackSeen = Promise.withResolvers<void>()
        // This peer starts a graph, never answers its first callback and then
        // disappears, as a crashed runner process would.
        const orphan = new AgentEnvironmentChannel(socket, frame => {
            if (frame.kind === 'callback')
                callbackSeen.resolve()
        })
        await orphan.send({
            kind: 'start',
            invocation: 'graph',
            manifest: manifest('thread-orphan'),
        })
        await callbackSeen.promise
        const release = Promise.withResolvers<void>()
        const sibling = environment.graph(
            manifest('thread-kept'),
            new TrustedAuthority(async () => {
                await release.promise

                return new AIMessage('Kept.')
            }).call,
            new AbortController().signal,
        )
        await vi.waitFor(() => expect(server.status().active).toBe(2))

        socket.destroy()

        await vi.waitFor(() => expect(server.status().active).toBe(1))
        release.resolve()
        expect(lastText(await sibling)).toBe('Kept.')
    })

    it('refuses work beyond its capacity and stops running work when it drains', async () => {
        const path = socketPath()
        const {
            stop,
            server,
        } = await openServer(path, 1)
        const environment = openAgentEnvironment(path, new AbortController().signal)
        const blocked = Promise.withResolvers<void>()
        const running = environment.graph(
            manifest('thread-held'),
            new TrustedAuthority(async () => {
                blocked.resolve()

                return await new Promise<BaseMessage>(() => undefined)
            }).call,
            new AbortController().signal,
        )
        await blocked.promise

        await expect(environment.graph(
            manifest('thread-over'),
            new TrustedAuthority().call,
            new AbortController().signal,
        )).rejects.toThrow('AGENT_ENVIRONMENT_CAPACITY_REACHED')

        stop.abort()

        await expect(running).rejects.toThrow('AGENT_ENVIRONMENT_STOPPED')
        await server.closed
        expect(existsSync(path)).toBe(false)
    })

    it('stops a client without stopping the environment or other clients', async () => {
        const path = socketPath()
        const { server } = await openServer(path)
        const leaving = new AbortController()
        const departing = openAgentEnvironment(path, leaving.signal)
        const staying = openAgentEnvironment(path, new AbortController().signal)
        const blocked = Promise.withResolvers<void>()
        const abandoned = departing.graph(
            manifest('thread-departing'),
            new TrustedAuthority(async () => {
                blocked.resolve()

                return await new Promise<BaseMessage>(() => undefined)
            }).call,
            new AbortController().signal,
        )
        await blocked.promise

        leaving.abort(new Error('Runner stopping this client'))

        await expect(abandoned).rejects.toThrow('Runner stopping this client')
        await expect(departing.graph(
            manifest('thread-after-stop'),
            new TrustedAuthority().call,
            new AbortController().signal,
        )).rejects.toThrow('Runner stopping this client')
        expect(lastText(await staying.graph(
            manifest('thread-staying'),
            new TrustedAuthority().call,
            new AbortController().signal,
        ))).toBe('Done.')
        expect(server.status()).toMatchObject({
            active: 0,
            draining: false,
        })
    })

    it('closes connections that send an oversized, malformed or partial frame and keeps serving', async () => {
        const path = socketPath()
        await openServer(path)
        const oversized = await rawConnection(path)
        const header = Buffer.alloc(4)
        header.writeUInt32BE(96 * 1024 * 1024 + 1)
        oversized.write(header)
        await closedSocket(oversized)

        const malformed = await rawConnection(path)
        header.writeUInt32BE(5)
        malformed.write(Buffer.concat([header, Buffer.from('nope!')]))
        await closedSocket(malformed)

        const partial = await rawConnection(path)
        header.writeUInt32BE(1_000)
        partial.write(Buffer.concat([header, Buffer.from('{"kind"')]))
        partial.destroy()

        const empty = await rawConnection(path)
        empty.write(Buffer.from([0, 0, 0, 0]))
        await closedSocket(empty)

        const environment = openAgentEnvironment(path, new AbortController().signal)
        await expect(environment.ready).resolves.toBeUndefined()
    })

    it('becomes ready once an environment starts listening later', async () => {
        const path = socketPath()
        const environment = openAgentEnvironment(path, new AbortController().signal)
        let ready = false
        const watching = (async () => {
            await environment.ready
            ready = true
        })()

        await new Promise(resolve => setTimeout(resolve, 150))
        expect(ready).toBe(false)
        await openServer(path)
        await watching
        expect(ready).toBe(true)
    })
})

// =============================================================================
// SOCKET AND PROCESS BOUNDARY
// =============================================================================

describe('Lixpi agent environment boundary', () => {
    it('requires a private control directory and replaces only its own stale socket', async () => {
        const shared = mkdtempSync(join(tmpdir(), 'lixpi-env-'))
        directories.push(shared)
        chmodSync(shared, 0o777)

        await expect(AgentEnvironmentServer.open({
            socketPath: join(shared, 'environment.sock'),
            capacity: 1,
            stop: new AbortController().signal,
        })).rejects.toThrow('AGENT_ENVIRONMENT_CONTROL_DIRECTORY_INVALID')

        const path = socketPath()
        const stale = createServer()
        await new Promise<void>(resolve => stale.listen(path, () => resolve()))
        // Leave the socket file behind, as a crashed daemon would.
        stale.close()
        await openServer(path)

        await expect(openAgentEnvironment(path, new AbortController().signal).ready).resolves.toBeUndefined()
    })

    it('refuses an active socket without replacing its listener', async () => {
        const path = socketPath()
        await openServer(path)
        const inode = lstatSync(path).ino

        await expect(AgentEnvironmentServer.open({
            socketPath: path,
            capacity: 1,
            stop: new AbortController().signal,
        })).rejects.toThrow('AGENT_ENVIRONMENT_CONTROL_SOCKET_IN_USE')

        expect(lstatSync(path).ino).toBe(inode)
        await expect(openAgentEnvironment(path, AbortSignal.timeout(1000)).ready).resolves.toBeUndefined()
    })

    it('admits only the dedicated participant across multiple invocations', async () => {
        const path = socketPath()
        const stop = new AbortController()
        const dedicated = {
            isolation: 'dedicated',
            participantKey: 'd'.repeat(64),
        } as const
        let active = true
        const server = await AgentEnvironmentServer.open({
            socketPath: path,
            capacity: 1,
            participantKey: dedicated.participantKey,
            leaseActive: () => active,
            stop: stop.signal,
        })
        const client = openAgentEnvironment(path, stop.signal)
        const authority = new TrustedAuthority()

        try {
            await expect(client.graph(manifest('shared'), authority.call, stop.signal)).rejects.toThrow('AGENT_ENVIRONMENT_PLACEMENT_DENIED')
            await expect(client.graph({
                ...manifest('other-dedicated'),
                environment: {
                    ...dedicated,
                    participantKey: 'b'.repeat(64),
                },
            }, authority.call, stop.signal)).rejects.toThrow('AGENT_ENVIRONMENT_PLACEMENT_DENIED')
            expect(authority.operations).toEqual([])

            for (const turn of ['first', 'second'])
                expect(lastText(await client.graph({
                    ...manifest(turn),
                    environment: dedicated,
                }, authority.call, stop.signal))).toBe('Done.')

            active = false
            await expect(client.graph({
                ...manifest('expired'),
                environment: dedicated,
            }, authority.call, stop.signal)).rejects.toThrow('AGENT_ENVIRONMENT_LEASE_EXPIRED')
        } finally {
            stop.abort()
            await server.closed
        }
    })

    it('refuses to start with broker or provider credentials in its environment', () => {
        expect(() => assertCredentialFreeEnvironment({
            PATH: '/usr/bin',
            LIXPI_AGENT_ENVIRONMENT_SOCKET: '/run/lixpi-agent-environment/environment.sock',
        })).not.toThrow()
        expect(() => assertCredentialFreeEnvironment({
            PATH: '/usr/bin',
            NATS_SERVERS: 'nats://example',
            OPENAI_API_KEY: 'set',
        })).toThrow('AGENT_ENVIRONMENT_VARIABLES_REFUSED: NATS_SERVERS, OPENAI_API_KEY')
    })

    it('rejects a capacity outside the supported range', async () => {
        await expect(AgentEnvironmentServer.open({
            socketPath: socketPath(),
            capacity: 33,
            stop: new AbortController().signal,
        })).rejects.toThrow('AGENT_ENVIRONMENT_CAPACITY_INVALID')
    })
})

// =============================================================================
// CLIENT AGAINST A MISBEHAVING ENVIRONMENT
// =============================================================================

// An environment that answers with whatever the test scripts, to check what
// the runner side accepts.
class ScriptedEnvironment {
    readonly replies: Array<Record<string, unknown>> = []
    private readonly server: Server

    constructor(
        readonly path: string,
        private readonly script: (channel: AgentEnvironmentChannel, frame: Record<string, unknown>) => Promise<void>,
    ) {
        this.server = createServer(socket => {
            const channel: AgentEnvironmentChannel = new AgentEnvironmentChannel(socket, async frame => {
                if (
                    frame.kind === 'ok'
                    || frame.kind === 'failed'
                )
                    this.replies.push(frame)

                await this.script(channel, frame)
            })
        })
    }

    async listen(): Promise<void> {
        await new Promise<void>(resolve => this.server.listen(this.path, () => resolve()))
    }

    async close(): Promise<void> {
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }
}

describe('Lixpi agent environment client', () => {
    it.skipIf(process.platform !== 'linux')('reaches a socket whose runner pathname exceeds the Linux limit', async () => {
        const root = mkdtempSync(join(tmpdir(), 'lixpi-long-env-'))
        directories.push(root)
        const workspace = join(root, 'participant-'.repeat(10))
        mkdirSync(workspace, { mode: 0o700 })
        const fd = openSync(workspace, 'r')
        const scripted = new ScriptedEnvironment(`/proc/self/fd/${fd}/environment.sock`, async (channel, frame) => {
            if (frame.kind === 'status')
                await channel.send({
                    kind: 'ready',
                    capacity: 1,
                    active: 0,
                    draining: false,
                })
            else if (frame.kind === 'start')
                await channel.send({
                    kind: 'complete',
                    messages: [new AIMessage('Done.')],
                })
        })

        try {
            await scripted.listen()
            const fullPath = join(workspace, 'environment.sock')
            expect(Buffer.byteLength(fullPath)).toBeGreaterThan(107)
            const client = openAgentEnvironment(fullPath, AbortSignal.timeout(2000))

            await expect(client.ready).resolves.toBeUndefined()
            const authority = new TrustedAuthority()
            expect(lastText(await client.graph(manifest('long-path'), authority.call, AbortSignal.timeout(2000)))).toBe('Done.')
        } finally {
            await scripted.close()
            closeSync(fd)
        }
    })

    it('cancels a blocked initial write when the environment never reads a large invocation', async () => {
        const path = socketPath()
        const sockets = new Set<Socket>()
        const server = createServer({ pauseOnConnect: true }, socket => {
            sockets.add(socket)
            socket.once('close', () => sockets.delete(socket))
        })
        await new Promise<void>(resolve => server.listen(path, resolve))
        const stop = new AbortController()
        const cancel = new AbortController()
        const reason = new Error('Cancelled a blocked start')
        const authority = new TrustedAuthority()
        const attempt = async (): Promise<unknown> => {
            try {
                return await openAgentEnvironment(path, stop.signal).graph({
                    ...manifest('blocked-send'),
                    systemPrompt: 'x'.repeat(2 * 1024 * 1024),
                }, authority.call, cancel.signal)
            } catch (error) {
                return error
            }
        }

        try {
            const pending = attempt()

            await vi.waitFor(() => expect(sockets.size).toBe(1))
            await delay(50)
            cancel.abort(reason)

            const result = await Promise.race([pending, delay(1500, undefined, { ref: false })])
            expect(result).toBe(reason)
            expect(authority.operations).toEqual([])
        } finally {
            stop.abort()

            for (const socket of sockets)
                socket.destroy()

            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    it('denies an input invocation any callback except its checkpoints', async () => {
        const scripted = new ScriptedEnvironment(socketPath(), async (channel, frame) => {
            if (frame.kind === 'start')
                await channel.send({
                    kind: 'callback',
                    id: 1,
                    callback: {
                        operation: 'invoke-tool',
                        name: 'write',
                        input: {},
                        callId: 'call',
                    },
                })
            else if (frame.kind === 'failed')
                await channel.send({
                    kind: 'failed',
                    callback: 1,
                })
        })
        await scripted.listen()
        const call = vi.fn()

        try {
            await expect(openAgentEnvironment(scripted.path, new AbortController().signal).input(
                inputManifest(),
                call,
                new AbortController().signal,
            )).rejects.toThrow('AGENT_ENVIRONMENT_CALLBACK_DENIED')
            expect(call).not.toHaveBeenCalled()
            expect(scripted.replies).toEqual([expect.objectContaining({
                kind: 'failed',
                id: 1,
            })])
        } finally {
            await scripted.close()
        }
    })

    it('rejects results that are not messages and repeated callback ids', async () => {
        const cases = [
            {
                kind: 'complete',
                messages: [{ text: 'not a message' }],
            },
            {
                kind: 'callback',
                id: 0,
                callback: { operation: 'seed' },
            },
            {
                kind: 'failed',
                code: 'CONVERSATION_AUTHORED_ERROR',
            },
        ]

        for (const reply of cases) {
            const scripted = new ScriptedEnvironment(socketPath(), async (channel, frame) => {
                if (frame.kind === 'start')
                    await channel.send(reply)
            })
            await scripted.listen()

            try {
                await expect(openAgentEnvironment(scripted.path, new AbortController().signal).graph(
                    manifest('thread-scripted'),
                    new TrustedAuthority().call,
                    new AbortController().signal,
                )).rejects.toThrow('AGENT_ENVIRONMENT_PROTOCOL_INVALID')
            } finally {
                await scripted.close()
            }
        }
    })

    it('refuses an environment that speaks another protocol version', async () => {
        const path = socketPath()
        const server = createServer(socket => {
            new AgentEnvironmentChannel(socket, async () => {
                const payload = Buffer.from(JSON.stringify({
                    protocolVersion: AGENT_ENVIRONMENT_PROTOCOL_VERSION + 1,
                    kind: 'ready',
                    capacity: 1,
                    active: 0,
                    draining: false,
                }))
                const header = Buffer.alloc(4)
                header.writeUInt32BE(payload.length)
                socket.end(Buffer.concat([header, payload]))
            })
        })
        await new Promise<void>(resolve => server.listen(path, () => resolve()))

        try {
            await expect(openAgentEnvironment(path, new AbortController().signal).ready).rejects.toThrow('AGENT_ENVIRONMENT_PROTOCOL_MISMATCH')
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })
})
