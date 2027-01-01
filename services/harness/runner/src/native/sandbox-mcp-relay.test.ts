import { spawn } from 'node:child_process'
import {
    chmod,
    mkdir,
    mkdtemp,
    rm,
    stat,
} from 'node:fs/promises'
import {
    createConnection,
    type Socket,
} from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
    CONVERSATION_MCP_IMAGE_CHUNK_METHOD,
    CONVERSATION_MCP_IMAGE_MAX_BYTES,
} from '@lixpi/constants'
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    claudeMcpArguments,
    codexMcpArguments,
    SandboxMcpRelays,
} from './sandbox-mcp-relay.ts'

const rpc = (id: number, method: string, params?: unknown) => ({
    jsonrpc: '2.0',
    id,
    method,
    params,
})

class RelayPeer {
    private readonly socket: Socket
    private readonly lines: AsyncIterator<string>

    constructor(path: string) {
        this.socket = createConnection(path)
        const readline = createInterface({ input: this.socket })
        this.lines = readline[Symbol.asyncIterator]()
    }

    send = (payload: unknown): void => void this.socket.write(`${JSON.stringify(payload)}\n`)

    receive = async (): Promise<unknown> => {
        const line = (await this.lines.next()).value

        return JSON.parse(line)
    }

    closed = async (): Promise<boolean> => (await this.lines.next()).done === true

    close = (): void => void this.socket.destroy()
}

describe('sandbox MCP relay', () => {
    it('relays a full trusted image while refusing the private chunk method from the sandbox', async () => {
        const directory = await mkdtemp('/tmp/lixpi-image-mcp-')
        const instanceId = `sbx-${'2'.repeat(32)}`
        const relays = new SandboxMcpRelays(directory, `${process.getuid?.()}:${process.getgid?.()}`)
        const data = Buffer.alloc(CONVERSATION_MCP_IMAGE_MAX_BYTES, 41).toString('base64')
        const seen: unknown[] = []
        const relay = relays.create(instanceId, async request => {
            seen.push(request.method)

            return {
                jsonrpc: '2.0',
                id: request.id,
                result: { content: [{
                    type: 'image',
                    mimeType: 'image/png',
                    data,
                }] },
            }
        })
        let peer: RelayPeer | undefined

        try {
            const mount = await relays.mount(instanceId)
            await relay.start()
            peer = new RelayPeer(join(mount, 'relay.sock'))
            peer.send(rpc(1, 'initialize'))
            await peer.receive()
            peer.send({
                jsonrpc: '2.0',
                method: 'notifications/initialized',
            })
            peer.send(rpc(2, CONVERSATION_MCP_IMAGE_CHUNK_METHOD))
            expect(await peer.receive()).toMatchObject({
                id: 2,
                error: { code: -32000 },
            })
            peer.send(rpc(3, 'tools/call', { name: 'view_canvas' }))
            expect(await peer.receive()).toMatchObject({
                id: 3,
                result: { content: [{
                    type: 'image',
                    data,
                }] },
            })
            expect(seen).toEqual(['tools/call'])
        } finally {
            peer?.close()
            relay.close()
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })

    it.runIf(process.getuid?.() === 0)('accepts only the assigned group on a shared relay socket', async () => {
        const directory = await mkdtemp('/tmp/lixpi-shared-mcp-')
        const instanceId = `sbx-${'1'.repeat(32)}`
        const group = 300_002
        const relays = new SandboxMcpRelays(directory, '10001:10001')
        const relay = relays.create(instanceId, async () => undefined, '10001:10001', group)

        try {
            await chmod(directory, 0o711)
            const parent = join(directory, 'mcp')
            await mkdir(parent, { mode: 0o700 })
            const mount = await relays.mount(instanceId)
            await relay.start()
            const socket = join(mount, 'relay.sock')
            const {
                uid,
                gid,
                mode,
            } = await stat(socket)
            expect((await stat(parent)).mode & 0o777).toBe(0o711)
            expect([uid, gid, mode & 0o777]).toEqual([0, group, 0o060])

            const connect = (gid: number) => new Promise<number | null>(resolve => {
                const child = spawn(process.execPath, [
                    '-e',
                    'const s=require("node:net").createConnection(process.argv[1]); s.on("connect",()=>s.destroy()); s.on("error",()=>{process.exitCode=1})',
                    socket,
                ], {
                    uid: 10001,
                    gid,
                })
                child.once('exit', resolve)
            })
            expect(await connect(group)).toBe(0)
            expect(await connect(group + 1)).toBe(1)
        } finally {
            relay.close()
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })

    it('gives each sandbox a private socket and refuses tools without an authorized execution', async () => {
        const directory = await mkdtemp('/tmp/lixpi-runner-mcp-')
        const firstId = `sbx-${'a'.repeat(32)}`
        const secondId = `sbx-${'b'.repeat(32)}`
        const relays = new SandboxMcpRelays(directory, `${process.getuid?.()}:${process.getgid?.()}`)
        let authorized = false
        const first = relays.create(firstId, async request => authorized
            ? {
                jsonrpc: '2.0',
                id: request.id,
                result: { tools: [{ name: 'first-instance-tool' }] },
            }
            : undefined)
        const second = relays.create(secondId, async request => ({
            jsonrpc: '2.0',
            id: request.id,
            result: { tools: [] },
        }))
        let firstPeer: RelayPeer | undefined
        let secondPeer: RelayPeer | undefined

        try {
            const firstDirectory = await relays.mount(firstId)
            const secondDirectory = await relays.mount(secondId)
            expect(firstDirectory).not.toBe(secondDirectory)

            await first.start()
            await second.start()
            const firstPath = join(firstDirectory, 'relay.sock')
            const secondPath = join(secondDirectory, 'relay.sock')
            expect((await stat(firstPath)).mode & 0o777).toBe(0o600)
            firstPeer = new RelayPeer(firstPath)
            secondPeer = new RelayPeer(secondPath)

            for (const peer of [firstPeer, secondPeer]) {
                peer.send(rpc(1, 'initialize', { protocolVersion: '2025-11-25' }))
                expect(await peer.receive()).toMatchObject({ result: { capabilities: { tools: { listChanged: true } } } })
                peer.send({
                    jsonrpc: '2.0',
                    method: 'notifications/initialized',
                })
            }

            firstPeer.send(rpc(2, 'tools/call', {
                name: 'first-instance-tool',
                arguments: {},
            }))
            expect(await firstPeer.receive()).toMatchObject({
                id: 2,
                error: { code: -32000 },
            })
            firstPeer.send(rpc(3, 'tools/list'))
            expect(await firstPeer.receive()).toMatchObject({
                id: 3,
                result: { tools: [] },
            })

            firstPeer.send(rpc(7, 'resources/list'))
            expect(await firstPeer.receive()).toMatchObject({
                id: 7,
                result: { resources: [] },
            })
            firstPeer.send(rpc(8, 'resources/read', { uri: 'lixpi://example' }))
            expect(await firstPeer.receive()).toMatchObject({
                id: 8,
                error: { code: -32000 },
            })

            authorized = true
            first.listChanged()
            expect(await firstPeer.receive()).toMatchObject({ method: 'notifications/tools/list_changed' })
            expect(await firstPeer.receive()).toMatchObject({ method: 'notifications/resources/list_changed' })
            firstPeer.send(rpc(4, 'tools/list'))
            expect(await firstPeer.receive()).toMatchObject({
                id: 4,
                result: { tools: [{ name: 'first-instance-tool' }] },
            })

            secondPeer.send(rpc(4, 'tools/list'))
            expect(await secondPeer.receive()).toMatchObject({
                id: 4,
                result: { tools: [] },
            })

            first.disconnectClients()
            expect(await firstPeer.closed()).toBe(true)
            firstPeer = new RelayPeer(firstPath)
            firstPeer.send(rpc(5, 'initialize'))
            expect(await firstPeer.receive()).toMatchObject({
                id: 5,
                result: {
                    serverInfo: { name: 'lixpi' },
                    instructions: expect.stringMatching(/Deliver ordinary content, media and charts in the conversation.*explicitly requested canvas or document changes.*list_workspace_artifacts.*standalone document tools.*search_chart_catalog.*templateId.*definition/),
                },
            })
            secondPeer.send(rpc(5, 'ping'))
            expect(await secondPeer.receive()).toEqual({
                jsonrpc: '2.0',
                id: 5,
                result: {},
            })
        } finally {
            firstPeer?.close()
            secondPeer?.close()
            first.close()
            second.close()
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })

    it('configures both native harnesses to run the same sandbox-local stdio transport', () => {
        expect(codexMcpArguments()).toEqual([
            '--config',
            'mcp_servers.lixpi.command="node"',
            '--config',
            'mcp_servers.lixpi.args=["--experimental-transform-types","/run/lixpi-mcp/relay.ts"]',
        ])
        expect(JSON.parse(claudeMcpArguments()[1])).toMatchObject({
            mcpServers: {
                lixpi: {
                    command: 'node',
                    args: ['--experimental-transform-types', '/run/lixpi-mcp/relay.ts'],
                },
            },
        })
    })
})
