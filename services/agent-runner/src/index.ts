import {
    access,
    readFile,
} from 'node:fs/promises'
import { WorkspaceFilesystem, launchWorkspaceWorker } from './sandbox/workspace-filesystem.ts'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import {
    type AgentRunnerTerminalControlRequest,
    type CodexAccountControl,
    type ClaudeAccountStatusRequest,
} from '@lixpi/constants'
import { err } from '@lixpi/debug-tools'
import NatsService from '@lixpi/nats-service'
import { AgentRunner } from './agent-runner.ts'
import { CLAUDE_TERMINAL_SOCKET_DIRECTORY } from './native/claude-settings-profile.ts'
import { NativeRunnerParticipants } from './native/native-runner-participants.ts'
import { SandboxCredentialFiles } from './native/sandbox-credential-files.ts'
import { SandboxMcpRelays } from './native/sandbox-mcp-relay.ts'
import {
    runnerControlSubject,
    runnerRegistrationSubject,
    runnerSubjectToken,
    type RunnerInventory,
    type RunnerControlRequest,
} from './runner-protocol.ts'
import { FileRunnerState } from './runner-state.ts'
import {
    resolveLocalSandboxPath,
    readLocalSandboxSourceIdentity,
} from './sandbox/local-sandbox-path.ts'
import { DockerSandboxEngine } from './sandbox/sandbox-engine.ts'
import { normalizeAbsolutePath } from './sandbox/sandbox-grants.ts'
import {
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

const requiredEnvironment = (name: string): string => {
    const value = process.env[name]?.trim()

    if (!value)
        throw new Error(`The runner requires ${name}.`)

    return value
}

const readNatsSeed = async (): Promise<string> => {
    const seed = process.env.NATS_AGENT_RUNNER_NKEY_SEED?.trim()
    const seedFile = process.env.NATS_AGENT_RUNNER_NKEY_SEED_FILE?.trim()

    if (
        seed
        && seedFile
    )
        throw new Error('The runner needs one NATS credential source.')

    if (seedFile) {
        const file = normalizeAbsolutePath(seedFile, 'NATS credential file')
        const content = await readFile(file, 'utf8')

        if (content.trim())
            return content.trim()
    }

    if (!seed)
        throw new Error('The runner needs its enrollment NATS credential.')

    return seed
}

const exists = async (path: string): Promise<boolean> => {
    try {
        await access(path)

        return true
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
            return false

        throw error
    }
}

const main = async (): Promise<void> => {
    const directory = normalizeAbsolutePath(
        requiredEnvironment('AGENT_RUNNER_STATE_DIRECTORY'),
        'Runner state directory',
    )
    const configFile = normalizeAbsolutePath(
        requiredEnvironment('AGENT_RUNNER_CONFIG_FILE'),
        'Runner configuration file',
    )
    const socketPath = normalizeAbsolutePath(
        requiredEnvironment('AGENT_RUNNER_DOCKER_SOCKET'),
        'Container engine socket',
    )
    const config = JSON.parse(await readFile(configFile, 'utf8')) as SandboxRunnerConfig
    const runnerId = process.env.AGENT_RUNNER_ID?.trim() || config.runnerId
    const state = new FileRunnerState(directory)
    const engine = new DockerSandboxEngine(socketPath, requiredEnvironment('AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE'))
    let filesystem: WorkspaceFilesystem | undefined
    const writes = config.profiles.some(profile => profile.fileResources?.some(resource => resource.accessModes.includes('read-write')))
    const runtime = writes || config.profiles.some(profile => profile.mcpRelay) ? await engine.workspaceFilesystemRuntime(directory) : undefined
    if (writes && runtime) {
        filesystem = new WorkspaceFilesystem(directory, runtime.engineDirectory, launchWorkspaceWorker(socketPath, runtime.image, runnerId))
        await filesystem.initialize()
    }
    const mcpRelays = new SandboxMcpRelays(directory, config.sandboxUser, runtime?.engineDirectory)
    const runner = new AgentRunner(
        {
            ...config,
            runnerId,
            protectedPaths: [
                ...config.protectedPaths,
                socketPath,
                configFile,
                directory,
                ...(config.credentialRoot ? [config.credentialRoot] : []),
                ...(config.claudeSettings ? [CLAUDE_TERMINAL_SOCKET_DIRECTORY] : []),
                ...(process.env.NATS_AGENT_RUNNER_NKEY_SEED_FILE ? [process.env.NATS_AGENT_RUNNER_NKEY_SEED_FILE.trim()] : []),
            ],
        },
        {
            engine,
            store: state,
            workspaceFilesystem: filesystem,
            terminalState: state,
            credentials: new SandboxCredentialFiles(config.credentialRoot),
            mcpRelays,
            resolvePath: resolveLocalSandboxPath,
            readSourceIdentity: readLocalSandboxSourceIdentity,
        },
    )

    const stopping = new AbortController()
    const stop = (): void => {
        runner.drain()
        stopping.abort()
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)

    await runner.initialize()
    await state.saveStatus(
        runner.inventory(),
    )

    let nativeParticipants: NativeRunnerParticipants | undefined

    const maintain = async (): Promise<void> => {
        while (!stopping.signal.aborted) {
            if (await exists(
                join(directory, 'drain-requested'),
            ))
                runner.drain()

            await runner.maintain()
            await nativeParticipants?.maintain()
            await state.saveStatus(
                runner.inventory(),
            )
            await setTimeout(1000)
        }
    }

    const register = async (): Promise<void> => {
        const token = runnerSubjectToken(runnerId)
        const connection = await NatsService.init({
            servers: requiredEnvironment('NATS_SERVERS').split(',').map(server => server.trim()),
            name: `agent-runner:${runnerId}`,
            userId: `svc:agent-runner:${token}`,
            inboxPrefix: `_INBOX.runner.${token}`,
            nkeySeed: await readNatsSeed(),
            subscriptions: [{
                subject: runnerControlSubject(runnerId),
                type: 'reply',
                handler: (request: RunnerControlRequest | AgentRunnerTerminalControlRequest | CodexAccountControl | ClaudeAccountStatusRequest) =>
                    request?.kind === 'claude-account' ? runner.controlClaudeAccount(request) : request?.kind === 'codex-account' ? runner.controlCodexAccount(request) : request?.kind === 'terminal-start'
                        || request?.kind === 'terminal-status'
                        || request?.kind === 'terminal-cancel'
                        ? runner.controlTerminal(request)
                        : runner.control(request),
            }],
        })
        nativeParticipants = new NativeRunnerParticipants(
            socketPath,
            runner,
            connection,
            state,
            mcpRelays,
        )

        try {
            while (!stopping.signal.aborted) {
                let accepted = false

                try {
                    const reply = await connection.request<RunnerInventory, { accepted?: boolean }>(
                        runnerRegistrationSubject(runnerId),
                        runner.inventory(true),
                    )
                    accepted = reply?.accepted === true
                } catch {
                    // A missed reply postpones launches until the API confirms enrollment.
                }

                runner.setEnrolled(accepted)
                await setTimeout(
                    15000,
                    undefined,
                    { signal: stopping.signal },
                )
            }
        } catch (error) {
            if (!stopping.signal.aborted)
                throw error
        } finally {
            runner.setEnrolled(false)
            nativeParticipants?.close()
            await connection.disconnect()
        }
    }

    try {
        await Promise.all([maintain(), register()])
    } finally {
        stop()

        try {
            await runner.shutdown()
        } finally {
            await state.saveStatus(
                runner.inventory(),
            )
            process.removeListener('SIGINT', stop)
            process.removeListener('SIGTERM', stop)
        }
    }
}

try {
    await main()
} catch {
    err('Agent runner stopped while initializing or maintaining its control connection.')
    process.exitCode = 1
}
