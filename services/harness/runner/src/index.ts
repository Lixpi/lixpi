import {
    access,
    mkdir,
    readFile,
} from 'node:fs/promises'
import {
    WorkspaceFilesystem,
    launchWorkspaceWorker,
} from './sandbox/workspace-filesystem.ts'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import {
    type AgentRunnerTerminalControlRequest,
    type CodexAccountControl,
    type ClaudeAccountStatusRequest,
} from '@lixpi/constants'
import { err } from '@lixpi/debug-tools'
import NatsService from '@lixpi/nats-service'
import { bedrockInference } from '@lixpi/agent-runtime/bedrock-inference'
import { openAgentEnvironment } from '@lixpi/agent-runtime/environment/client'
import { AgentRuntimeHost } from '@lixpi/agent-runtime/host'
import {
    createBedrockModelRoute,
    createOpenAIBedrockModelRoute,
    createOpenAIModelRoute,
} from '@lixpi/agent-runtime/model-invoker'
import {
    AGENT_HOSTED_MODEL_ROUTES,
    type AgentEnvironmentControl,
} from '@lixpi/agent-runtime/wire'
import { createPipelinePromptInferenceRoutes } from '@lixpi/agent-runtime/pipeline-prompt'
import { createStabilityInferenceRoutes } from '@lixpi/agent-runtime/stability-image'
import { createStructuredVlmRoutes } from '@lixpi/agent-runtime/structured-vlm/runner'
import { createMediaInferenceRoutes } from '@lixpi/agent-runtime/media/runner'
import { AgentRunner } from './agent-runner.ts'
import { BytePlusVerificationAdapter } from './inference/byteplus-verification.ts'
import { createLocalModelRoutes } from './inference/local-model-routes.ts'
import { CLAUDE_TERMINAL_SOCKET_DIRECTORY } from './native/claude-settings-profile.ts'
import { NativeRunnerParticipants } from './native/native-runner-participants.ts'
import { SandboxCredentialFiles } from './native/sandbox-credential-files.ts'
import { SandboxMcpRelays } from './native/sandbox-mcp-relay.ts'
import {
    SHARED_RELAY_DIRECTORY,
    SharedNativeEnvironments,
} from './native/shared-native-environments.ts'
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
import { GraphEnvironments } from './sandbox/graph-environments.ts'
import { normalizeAbsolutePath } from './sandbox/sandbox-grants.ts'
import {
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

type RunnerRegistration = {
    accepted: boolean
    builtInAgent?: true
}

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

const inferenceRoutes = (scratchDirectory: string) => {
    const routes = new Map([
        ...createStructuredVlmRoutes(),
        ...createStabilityInferenceRoutes(),
        ...createPipelinePromptInferenceRoutes(),
        ...createMediaInferenceRoutes({ scratchDirectory }),
    ])

    const verification = new BytePlusVerificationAdapter(process.env)

    if (verification.configured)
        routes.set('provider-verification-byteplus', async (
            request,
            _call,
            signal,
        ) => {
            if (request.operation === 'provider-verification-start')
                return {
                    operation: request.operation,
                    value: await verification.start(request.input, signal),
                }

            if (request.operation === 'provider-verification-exchange')
                return {
                    operation: request.operation,
                    value: await verification.exchange(request.input, signal),
                }

            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')
        })

    return routes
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
    const sharedDirectory = process.env.AGENT_RUNNER_NATIVE_ENVIRONMENT_DIRECTORY?.trim()
    const shared = sharedDirectory ? new SharedNativeEnvironments(sharedDirectory) : undefined
    const engine = new DockerSandboxEngine(
        socketPath,
        requiredEnvironment('AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE'),
        shared,
    )
    let filesystem: WorkspaceFilesystem | undefined
    const writes = config.profiles.some(profile => profile.fileResources?.some(resource => resource.accessModes.includes('read-write')))
    const runtime = writes
        || config.profiles.some(profile => profile.mcpRelay)
        ? await engine.workspaceFilesystemRuntime(directory)
        : undefined

    if (
        writes
        && runtime
    ) {
        filesystem = new WorkspaceFilesystem(
            directory,
            runtime.engineDirectory,
            launchWorkspaceWorker(
                socketPath,
                runtime.image,
                runnerId,
            ),
        )
        await filesystem.initialize()
    }

    const mcpRelays = new SandboxMcpRelays(
        directory,
        config.sandboxUser,
        runtime?.engineDirectory,
    )
    const sharedMcpRelays = shared ? new SandboxMcpRelays(SHARED_RELAY_DIRECTORY, config.sandboxUser) : undefined
    const runner = new AgentRunner(
        {
            ...config,
            runnerId,
            protectedPaths: [
                ...config.protectedPaths,
                socketPath,
                configFile,
                directory,
                ...(sharedDirectory ? [sharedDirectory, SHARED_RELAY_DIRECTORY] : []),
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
            sharedMcpRelays,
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

    const graphImage = process.env.AGENT_RUNNER_GRAPH_ENVIRONMENT_IMAGE?.trim()
    const graphEnvironments = graphImage ? new GraphEnvironments({
        engine,
        runnerId,
        directory,
        sharedSocket: process.env.AGENT_RUNNER_GRAPH_ENVIRONMENT_SOCKET?.trim() || undefined,
        image: graphImage,
        limits: config.limits,
        capacity: config.capacity,
        leaseMs: config.maxLeaseMs,
        stop: stopping.signal,
        connect: openAgentEnvironment,
    }) : undefined
    await graphEnvironments?.initialize()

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
            await graphEnvironments?.maintain(runner.inventory().accepting).catch(
                () => err('A Lixpi agent environment lease could not be reconciled.'),
            )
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
                handler: async (request: RunnerControlRequest | AgentRunnerTerminalControlRequest | CodexAccountControl | ClaudeAccountStatusRequest | AgentEnvironmentControl) => {
                    switch (request?.kind) {
                        case 'agent-environment-prepare':
                        case 'agent-environment-confirm':
                        case 'agent-environment-release':
                            return await graphEnvironments?.control(request, runner.inventory().accepting) ?? { ok: false }
                        case 'claude-account':
                            return await runner.controlClaudeAccount(request)
                        case 'codex-account':
                            return await runner.controlCodexAccount(request)
                        case 'terminal-start':
                        case 'terminal-status':
                        case 'terminal-cancel':
                            return await runner.controlTerminal(request)
                        default:
                            return await runner.control(request)
                    }
                },
            }],
        })
        nativeParticipants = new NativeRunnerParticipants(
            socketPath,
            runner,
            connection,
            state,
            mcpRelays,
            shared,
            sharedMcpRelays,
        )
        let builtIn: {
            host: AgentRuntimeHost
            stop: AbortController
            transport: NonNullable<ReturnType<NatsService['getConnection']>>
        } | undefined

        const closeBuiltIn = async (): Promise<void> => {
            const current = builtIn
            builtIn = undefined
            runner.setBuiltInInventory()
            current?.stop.abort()
            await current?.host.closed
        }

        try {
            while (!stopping.signal.aborted) {
                let reply: RunnerRegistration | undefined

                try {
                    reply = await connection.request<RunnerInventory, RunnerRegistration>(
                        runnerRegistrationSubject(runnerId),
                        runner.inventory(true),
                        3000,
                        stopping.signal,
                    )
                } catch {
                    // A missed reply postpones launches until the API confirms enrollment.
                }

                runner.setEnrolled(reply?.accepted === true)
                const transport = connection.getConnection()

                if (
                    builtIn
                    && (transport !== builtIn.transport || (reply && reply.builtInAgent !== true) || !graphEnvironments?.sharedReady)
                )
                    await closeBuiltIn()

                if (
                    transport
                    && reply?.accepted === true
                    && reply.builtInAgent === true
                    && !builtIn
                    && graphEnvironments
                    && !stopping.signal.aborted
                ) {
                    try {
                        await graphEnvironments.ready(stopping.signal)
                    } catch {
                        if (stopping.signal.aborted)
                            break

                        err('Lixpi agent environment is unavailable on this runner.')
                        await setTimeout(
                            1000,
                            undefined,
                            { signal: stopping.signal },
                        )

                        continue
                    }

                    const {
                        routes,
                        models,
                    } = createLocalModelRoutes(
                        runnerId,
                        config.location === 'customer'
                            && process.env.ENVIRONMENT === 'local'
                            ? config.localModels
                            : undefined,
                    )

                    if (bedrockInference.isEnabledFor('anthropic'))
                        routes.set(
                            AGENT_HOSTED_MODEL_ROUTES.anthropicBedrock,
                            createBedrockModelRoute(),
                        )

                    // The same flag that makes the catalog price OpenAI models
                    // at Bedrock selects the one OpenAI route this runner serves.
                    if (bedrockInference.isEnabledFor('openai'))
                        routes.set(
                            AGENT_HOSTED_MODEL_ROUTES.openaiBedrock,
                            createOpenAIBedrockModelRoute(),
                        )
                    else if (process.env.OPENAI_API_KEY?.trim())
                        routes.set(
                            AGENT_HOSTED_MODEL_ROUTES.openai,
                            createOpenAIModelRoute(),
                        )

                    const runtimeStop = new AbortController()
                    const scratchDirectory = join(directory, 'media-scratch')
                    await mkdir(
                        scratchDirectory,
                        {
                            recursive: true,
                            mode: 0o700,
                        },
                    )
                    const host = await AgentRuntimeHost.open({
                        connection: transport,
                        runnerId,
                        routes,
                        inferenceRoutes: inferenceRoutes(scratchDirectory),
                        capacity: config.capacity,
                        acquireSlot: manifest => runner.acquireBuiltInSlot(
                            manifest.kind === 'agent' ? manifest.privateSandboxLaunchRequestId : undefined,
                        ),
                        executeGraph: graphEnvironments.graph,
                        executeInput: graphEnvironments.input,
                        prepareEnvironment: graphEnvironments.prepare,
                        stop: AbortSignal.any([stopping.signal, runtimeStop.signal]),
                    })
                    builtIn = {
                        host,
                        stop: runtimeStop,
                        transport,
                    }
                    runner.setBuiltInInventory({
                        routes: host.status().routes,
                        environments: ['shared', 'dedicated'],
                        readDedicatedFreeSlots: () => graphEnvironments.dedicatedFreeSlots,
                        ...(models.length > 0 && { models }),
                    })

                    const forgetClosedHost = async (): Promise<void> => {
                        try {
                            await host.closed
                        } catch {
                            err('Built-in agent dispatch stopped on the current runner connection.')
                        } finally {
                            if (builtIn?.host === host) {
                                builtIn = undefined
                                runner.setBuiltInInventory()
                            }
                        }
                    }
                    void forgetClosedHost()

                    // Publish the ready inventory immediately after opening its dispatch subscription.
                    continue
                }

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

            try {
                await closeBuiltIn()
            } finally {
                nativeParticipants?.close()
                await connection.disconnect()
            }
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
