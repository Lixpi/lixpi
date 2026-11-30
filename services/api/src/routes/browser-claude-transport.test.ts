import {
    mkdtemp,
    rm,
} from 'node:fs/promises'
import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    type ClaudeAccountStatusRequest,
    type AgentRunnerTerminalControlRequest,
} from '@lixpi/constants'
import {
    type AgentRunnerEnrollment,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import { describe, expect, it, vi } from 'vitest'
import {
    RunnerBrowserClaudeTerminal,
    browserClaudeTerminalPath,
    type BrowserClaudeLaunch,
} from './browser-claude-transport.ts'

const runnerId = 'local-runner'
const requestId = 'a'.repeat(64)
const customerId = 'b'.repeat(64)
const profileScope = 'c'.repeat(64)
const terminalId = 'd'.repeat(64)
const target = {
    requestId,
    customerId,
    profileScope,
}
const input: BrowserClaudeLaunch = {
    ...target,
    mode: 'session',
}
const enrolled: AgentRunnerEnrollment = {
    runnerId,
    customerId,
    location: 'customer',
    publicKey: 'fixture',
    profileIds: ['interactive-fixture'],
    capabilities: ['direct-terminal'],
}
const subject = `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`
const proof = (state: 'starting' | 'ready' | 'stopped') => ({
    ok: true,
    ...target,
    terminalId,
    state,
})

const createTerminal = (
    enrollment?: AgentRunnerEnrollment,
    selectedRunnerId = runnerId,
    socketDirectory?: string,
) => {
    const request = vi.fn<(subject: string, input: AgentRunnerTerminalControlRequest | ClaudeAccountStatusRequest) => Promise<unknown>>()
    const terminal = new RunnerBrowserClaudeTerminal({
        runnerId: selectedRunnerId,
        directory: { enrollment: () => enrollment },
        requester: { request },
        socketDirectory,
    })

    return {
        terminal,
        request,
    }
}

const listen = async (
    path: string,
    handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> =>
    await new Promise((resolve, reject) => {
        const server = createServer(handler)
        server.once('error', reject)
        server.listen(path, () => resolve(server))
    })

describe('runner browser terminal placement', () => {
    it.each([
        ['no trust enrollment', undefined, runnerId],
        ['no configured runner', enrolled, ''],
        ['a different runner', {
            ...enrolled,
            runnerId: 'different-runner',
        }, runnerId],
        ['a hosted runner', {
            ...enrolled,
            location: 'lixpi-hosted',
        }, runnerId],
        ['a different customer', {
            ...enrolled,
            customerId: '0'.repeat(64),
        }, runnerId],
        ['no terminal capability', {
            ...enrolled,
            capabilities: undefined,
        }, runnerId],
    ] as const)('does not request placement with %s', async (_, config, runner) => {
        const {
            terminal,
            request,
        } = createTerminal(config, runner)
        expect(await terminal.launch(input)).toEqual({ kind: 'unavailable' })
        expect(request).not.toHaveBeenCalled()
    })

    it('rejects a malformed target before making a runner request', async () => {
        const {
            terminal,
            request,
        } = createTerminal(enrolled)
        expect(await terminal.launch({
            ...input,
            requestId: `${requestId}\n`,
        })).toEqual({ kind: 'unavailable' })
        expect(request).not.toHaveBeenCalled()
    })

    it.each(['busy', 'unavailable', 'invalid'] as const)('uses a definite %s reply without trying other placement', async code => {
        const {
            terminal,
            request,
        } = createTerminal(enrolled)
        request.mockResolvedValue({
            ok: false,
            code,
        })
        expect(await terminal.launch(input)).toEqual({ kind: code === 'busy' ? 'busy' : 'unavailable' })
        expect(request.mock.calls.map(([, command]) => command.kind)).toEqual(['terminal-start'])
    })

    it.each(['lost', 'starting'] as const)('observes the same scoped placement after a %s start reply', async start => {
        const {
            terminal,
            request,
        } = createTerminal(enrolled)

        if (start === 'lost')
            request.mockRejectedValueOnce(new Error('Dropped start reply'))
        else
            request.mockResolvedValueOnce(proof('starting'))

        request.mockResolvedValueOnce(proof('ready'))
        expect(await terminal.launch(input)).toEqual({
            kind: 'created',
            id: terminalId,
        })
        expect(request.mock.calls.map(([address]) => address)).toEqual([subject, subject])
        expect(request.mock.calls[0]?.[1]).toEqual({
            ...input,
            kind: 'terminal-start',
            launchExpiresAt: expect.any(Number),
        })
        expect(request.mock.calls[1]?.[1]).toEqual({
            ...target,
            kind: 'terminal-status',
        })
    })

    it.each([
        {
            ...proof('ready'),
            requestId: '0'.repeat(64),
        },
        {
            ...proof('ready'),
            customerId: '0'.repeat(64),
        },
        {
            ...proof('ready'),
            profileScope: '0'.repeat(64),
        },
        {
            ...proof('ready'),
            terminalId: `${terminalId}\n`,
        },
    ])('fences a malformed or wrong-scope reply with the original signed cancellation', async answer => {
        const {
            terminal,
            request,
        } = createTerminal(enrolled)
        request.mockResolvedValueOnce(answer).mockResolvedValueOnce(proof('stopped'))
        expect(await terminal.launch(input)).toEqual({ kind: 'unavailable' })
        expect(request.mock.calls).toHaveLength(2)
        expect(request.mock.calls[1]?.[1]).toEqual({
            ...target,
            kind: 'terminal-cancel',
            launchExpiresAt: (request.mock.calls[0]?.[1] as { launchExpiresAt: number }).launchExpiresAt,
        })
        await expect(terminal.read(terminalId, 'token')).rejects.toThrow('Terminal is unavailable')
    })

    it('keeps an uncertain reservation when a later reply changes the observed terminal', async () => {
        const {
            terminal,
            request,
        } = createTerminal(enrolled)
        request.mockResolvedValueOnce(proof('starting'))
            .mockResolvedValueOnce({
                ...proof('ready'),
                terminalId: '0'.repeat(64),
            })
            .mockResolvedValueOnce({
                ...proof('stopped'),
                terminalId: '0'.repeat(64),
            })
        expect(await terminal.launch(input)).toEqual({ kind: 'uncertain' })
        expect(request.mock.calls.map(([, command]) => command.kind)).toEqual([
            'terminal-start',
            'terminal-status',
            'terminal-cancel',
        ])
    })
})

describe('runner browser terminal relay', () => {
    it('reads only the bound session alias and revokes it on signed cancellation', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'runner-terminal-'))
        const relay = vi.fn((request: IncomingMessage, response: ServerResponse) => {
            expect(request.method).toBe('GET')
            expect(request.url).toBe(`${browserClaudeTerminalPath(terminalId)}token`)
            expect(request.headers.authorization).toBeUndefined()
            response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
        })
        const server = await listen(join(directory, `session-${terminalId}.sock`), relay)
        const {
            terminal,
            request,
        } = createTerminal(enrolled, runnerId, directory)
        request.mockResolvedValueOnce(proof('ready')).mockResolvedValueOnce(proof('stopped'))

        try {
            await expect(terminal.read(terminalId, 'token')).rejects.toThrow('Terminal is unavailable')
            expect(await terminal.launch(input)).toEqual({
                kind: 'created',
                id: terminalId,
            })
            expect(await terminal.read(terminalId, 'token')).toMatchObject({
                status: 200,
                body: Buffer.from('{}'),
            })
            expect(relay).toHaveBeenCalledOnce()
            expect(await terminal.close(terminalId)).toBe(true)
            expect(request.mock.calls[1]?.[1]).toMatchObject({
                ...target,
                kind: 'terminal-cancel',
            })
            await expect(terminal.read(terminalId, 'token')).rejects.toThrow('Terminal is unavailable')
            expect(relay).toHaveBeenCalledOnce()
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()))
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })
})
