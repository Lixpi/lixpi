import {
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
            expect(await firstPeer.receive()).toMatchObject({ id: 5, result: { serverInfo: { name: 'lixpi' } } })
            secondPeer.send(rpc(5, 'ping'))
            expect(await secondPeer.receive()).toEqual({ jsonrpc: '2.0', id: 5, result: {} })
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
