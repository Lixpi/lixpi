import {
    createHash,
    randomUUID,
} from 'node:crypto'
import {
    chmod,
    chown,
    copyFile,
    mkdir,
    rm,
} from 'node:fs/promises'
import {
    createServer,
    type Server,
    type Socket,
} from 'node:net'
import {
    dirname,
    join,
} from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { CONVERSATION_MCP_IMAGE_RESULT_MAX_BYTES } from '@lixpi/constants'
import {
    nativeObject,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'

export const SANDBOX_MCP_DIRECTORY = '/run/lixpi-mcp'

const APPROVED_METHODS = new Set([
    'tools/list',
    'tools/call',
    'resources/list',
    'resources/read',
])
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_BUFFERED_OUTPUT = 256 * 1024
const MAX_CLIENTS = 8
const RELAY_SOCKET_NAME = 'relay.sock'
const SUPPORTED_PROTOCOLS = new Set([
    '2024-11-05',
    '2025-03-26',
    '2025-06-18',
    '2025-11-25',
])

type RelayHandler = (request: NativeMessage) => Promise<NativeMessage | undefined>

const mcpResult = (
    id: unknown,
    result: NativeMessage,
): NativeMessage => ({
    jsonrpc: '2.0',
    id,
    result,
})

const mcpUnavailable = (id: unknown): NativeMessage => ({
    jsonrpc: '2.0',
    id,
    error: {
        code: -32000,
        message: 'No authorized participant execution is available.',
    },
})

class McpRelayClient {
    private readonly connectionId = randomUUID()
    private readonly decoder = new StringDecoder('utf8')
    private buffered = ''
    private initialized = false

    constructor(
        private readonly socket: Socket,
        private readonly forward: RelayHandler,
    ) {
        void this.read()
    }

    private read = async (): Promise<void> => {
        try {
            for await (const chunk of this.socket) {
                this.buffered += this.decoder.write(chunk)
                let offset = this.buffered.indexOf('\n')

                while (offset >= 0) {
                    if (Buffer.byteLength(
                        this.buffered.slice(0, offset),
                    ) > MAX_REQUEST_BYTES)
                        return void this.socket.destroy()

                    const line = this.buffered.slice(0, offset)
                    this.buffered = this.buffered.slice(offset + 1)
                    const message = nativeObject(
                        JSON.parse(line),
                    )

                    if (this.socket.destroyed)
                        return

                    if (message)
                        await this.handle(message)

                    offset = this.buffered.indexOf('\n')
                }

                if (Buffer.byteLength(this.buffered) > MAX_REQUEST_BYTES)
                    return void this.socket.destroy()
            }
        } catch {
            this.socket.destroy()
        }
    }

    private handle = async (message: NativeMessage): Promise<void> => {
        const {
            id,
            method,
        } = message

        if (
            message.jsonrpc !== '2.0'
            || typeof method !== 'string'
        )
            return

        if (method === 'notifications/initialized') {
            this.initialized = true

            return
        }

        if (
            typeof id !== 'string'
            && typeof id !== 'number'
        )
            return

        if (method === 'initialize') {
            const proposed = nativeObject(message.params)?.protocolVersion
            this.send(
                mcpResult(
                    id,
                    {
                        protocolVersion: typeof proposed === 'string'
                            && SUPPORTED_PROTOCOLS.has(proposed)
                            ? proposed
                            : '2025-11-25',
                        capabilities: {
                            tools: { listChanged: true },
                            resources: { listChanged: true },
                        },
                        serverInfo: {
                            name: 'lixpi',
                            version: '0.1.0',
                        },
                        instructions: 'Deliver ordinary content, media and charts in the conversation. For explicitly requested canvas or document changes, use the authorized workspace tools. Resolve a named target with list_workspace_artifacts and supply its ID on each operation. Otherwise the tools use the selection captured when the message was sent. Create an artifact when the request calls for one. Use the standalone document tools for documents listed in the catalog and the canvas document tools for documents inside a canvas. When the available tools include search_chart_catalog and the user requests a chart, use it to find a chart template, then call it again with that templateId and build the ChartSpec from the returned sample. Keep the sample kind and definition unchanged, because the definition pins the template revision, and replace the title, columns and rows with the actual data. To show a chart in your reply, return a fenced code block with language chart containing one JSON ChartSpec. Include the same definition for authorized placements or edits. When editing a saved chart, keep its definition unless the user asks for another template.',
                    },
                ),
            )

            return
        }

        if (method === 'ping') {
            this.send(
                mcpResult(id, {}),
            )

            return
        }

        if (
            !this.initialized
            || !APPROVED_METHODS.has(method)
        ) {
            this.send(
                mcpUnavailable(id),
            )

            return
        }

        const upstreamId = createHash('sha256')
            .update(
                JSON.stringify([this.connectionId, id]),
            )
            .digest('hex')
        const forwarded = await this.forward({
            ...message,
            id:upstreamId,
        })
        const response = forwarded?.id === upstreamId ? {
            ...forwarded,
            id,
        } : undefined
        const idle = method === 'tools/list'
            ? { tools: [] }
            : method === 'resources/list'
                ? { resources: [] }
                : undefined
        const content = nativeObject(response?.result)?.content

        if (
            method === 'tools/call'
            && response
            && Array.isArray(content)
            && content.some(block => nativeObject(block)?.type === 'image')
        ) {
            await this.sendImage(response)

            return
        }

        this.send(response ?? (idle ? mcpResult(id, idle) : mcpUnavailable(id)))
    }

    listChanged = (): void => {
        if (!this.initialized)
            return

        this.send({
            jsonrpc: '2.0',
            method: 'notifications/tools/list_changed',
        })
        this.send({
            jsonrpc: '2.0',
            method: 'notifications/resources/list_changed',
        })
    }

    private send = (message: NativeMessage): void => {
        if (this.socket.destroyed)
            return

        const buffer = `${JSON.stringify(message)}\n`

        if (this.socket.writableLength + Buffer.byteLength(buffer) > MAX_BUFFERED_OUTPUT) {
            this.socket.destroy()

            return
        }

        this.socket.write(buffer)
    }

    private async sendImage(message: NativeMessage): Promise<void> {
        if (this.socket.destroyed)
            return

        const buffer = `${JSON.stringify(message)}\n`

        if (
            Buffer.byteLength(buffer) > CONVERSATION_MCP_IMAGE_RESULT_MAX_BYTES
            || this.socket.writableLength > MAX_BUFFERED_OUTPUT
        ) {
            this.socket.destroy()

            return
        }

        const timeout = setTimeout(() => this.socket.destroy(), 10_000).unref()

        try {
            await new Promise<void>(resolve => this.socket.write(buffer, () => resolve()))
        } finally {
            clearTimeout(timeout)
        }
    }

    close = (): void => void this.socket.destroy()
}

export class SandboxMcpRelay {
    private readonly clients = new Set<McpRelayClient>()
    private server?: Server

    constructor(
        private readonly path: string,
        private readonly owner: {
            uid: number
            gid: number
        },
        private readonly forward: RelayHandler,
        private readonly mode = 0o600,
    ) {}

    start = async (): Promise<void> => {
        await rm(this.path, { force: true })
        const server = createServer(socket => {
            if (this.clients.size >= MAX_CLIENTS) {
                socket.destroy()

                return
            }

            const client = new McpRelayClient(socket, this.forward)
            this.clients.add(client)
            socket.once('close', () => void this.clients.delete(client))
        })
        this.server = server
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(this.path, resolve)
        })
        await chmod(this.path, this.mode)
        await chown(
            this.path,
            this.owner.uid,
            this.owner.gid,
        )
    }

    listChanged = (): void => {
        for (const client of this.clients)
            client.listChanged()
    }

    disconnectClients = (): void => {
        for (const client of this.clients)
            client.close()

        this.clients.clear()
    }

    close = (): void => {
        this.disconnectClients()
        this.server?.close()
        this.server = undefined
    }
}

export class SandboxMcpRelays {
    private readonly owner: {
        uid: number
        gid: number
    }

    constructor(
        private readonly stateDirectory: string,
        sandboxUser: string,
        private readonly engineDirectory = stateDirectory,
    ) {
        const [uid, gid] = sandboxUser.split(':').map(Number)
        this.owner = {
            uid,
            gid,
        }
    }

    private directory = (instanceId: string): string => {
        if (!/^sbx-[a-f0-9]{32}$/.test(instanceId))
            throw new Error('The MCP relay instance ID is invalid.')

        return join(
            this.stateDirectory,
            'mcp',
            instanceId,
        )
    }

    mount = async (instanceId: string): Promise<string> => {
        const directory = this.directory(instanceId)

        if (Buffer.byteLength(
            join(directory, RELAY_SOCKET_NAME),
        ) >= 104)
            throw new Error('The runner state directory is too long for an MCP relay socket.')

        await mkdir(
            directory,
            {
                recursive: true,
                mode: 0o755,
            },
        )
        await chmod(
            dirname(directory),
            0o711,
        )
        await chmod(directory, 0o755)
        const script = join(directory, 'relay.ts')
        await copyFile(
            new URL('./mcp-stdio-relay.ts', import.meta.url),
            script,
        )
        await chmod(script, 0o444)

        return join(
            this.engineDirectory,
            'mcp',
            instanceId,
        )
    }

    create = (
        instanceId: string,
        forward: RelayHandler,
        sandboxUser?: string,
        sharedGroup?: number,
    ): SandboxMcpRelay => {
        const [uid, gid] = sandboxUser?.split(':').map(Number) ?? [this.owner.uid, this.owner.gid]

        return new SandboxMcpRelay(
            join(
                this.directory(instanceId),
                RELAY_SOCKET_NAME,
            ),
            sharedGroup ? {
                uid: 0,
                gid: sharedGroup,
            } : {
                uid,
                gid,
            },
            forward,
            sharedGroup ? 0o060 : 0o600,
        )
    }

    cleanup = async (instanceId: string): Promise<void> =>
        rm(
            this.directory(instanceId),
            {
                recursive: true,
                force: true,
            },
        )
}

const relayArguments = (directory: string) => ['--experimental-transform-types', `${directory}/relay.ts`]

export const codexMcpArguments = (directory = SANDBOX_MCP_DIRECTORY): string[] => [
    '--config',
    'mcp_servers.lixpi.command="node"',
    '--config',
    `mcp_servers.lixpi.args=${JSON.stringify(
        relayArguments(directory),
    )}`,
]

export const claudeMcpArguments = (directory = SANDBOX_MCP_DIRECTORY): string[] => [
    '--mcp-config',
    JSON.stringify({ mcpServers: { lixpi: {
        command: 'node',
        args: relayArguments(directory),
    } } }),
]
