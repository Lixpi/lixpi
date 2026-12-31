import process from 'process'
import express from 'express'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import chalk from 'chalk'
import {
    log,
    infoStr,
    err,
} from '@lixpi/debug-tools'

import NATS_Service, { NatsSubscriptionStartupError } from '@lixpi/nats-service'
import { NatsRegistrationClient } from '@lixpi/nats-service/registration'
import { AccountControlStream } from './services/account-control-stream.ts'
import {
    policyDigest,
    policySchemaVersion,
} from '@lixpi/nats-subject-registry/policy'
import { composeApiSubscriptions } from './NATS/create-nats-subscriptions.ts'

import { createServer } from 'http'

import { jwtAuthMiddleware } from './NATS/middleware/nats-auth-middleware.ts'
import { userSubjects } from './NATS/subscriptions/user-subjects.ts'
import { organizationMembershipSubjects } from './NATS/subscriptions/organization-membership-subjects.ts'
import { aiModelSubjects } from './NATS/subscriptions/ai-model-subjects.ts'
import {
    aiInteractionSubjects,
    setLlmModule,
} from './NATS/subscriptions/ai-interaction-subjects.ts'
import { mediaDescriptorSubjects } from './NATS/subscriptions/media-descriptor-subjects.ts'
import {
    configureWorkspaceAgentConfiguration,
    createWorkspaceAgentConfiguration,
} from './llm/agent/workspace-agent-configuration-adapters.ts'
import { workspaceSubjects } from './NATS/subscriptions/workspace-subjects.ts'
import { canvasCollaboration } from './services/canvas-collaboration.ts'
import { workspaceTreeService } from './services/workspace-tree-service.ts'
import { assetSubjects } from './NATS/subscriptions/asset-subjects.ts'
import { mediaGenerationRequestSubjects } from './NATS/subscriptions/media-generation-request-subjects.ts'
import { conversationSubjects } from './NATS/subscriptions/conversation-subjects.ts'
import { ConversationRepository } from './llm/agent/conversation-repository.ts'
import { ConversationRuntime } from './llm/agent/conversation-runtime.ts'
import { ConversationDispatcher } from './llm/agent/conversation-dispatcher.ts'
import { AgentConfiguration } from './llm/agent/agent-configuration.ts'
import {
    type ConversationMediaOperations,
} from './llm/agent/agent-pending-tools.ts'
import {
    capabilitySubjects,
    setCapabilityRunDispatcher,
} from './NATS/subscriptions/capability-subjects.ts'
import {
    promptReferenceSubjects,
    setPromptReferenceModuleCatalog,
} from './NATS/subscriptions/prompt-reference-subjects.ts'
import assetRoutes from './routes/asset-routes.ts'
import transientMediaRoutes from './routes/transient-media-routes.ts'
import workspaceExportRoutes from './routes/workspace-export-routes.ts'
import capabilityRoutes from './routes/capability-routes.ts'
import providerVerificationRoutes from './routes/provider-verification-routes.ts'
import {
    browserClaudeLocalOrigin,
    createBrowserClaudeRoutes,
} from './routes/browser-claude-routes.ts'
import { createBrowserCodexRoutes } from './routes/browser-codex-routes.ts'
import { createCodexAccountPort } from './services/codex-account-connection.ts'
import { RunnerBrowserClaudeTerminal } from './routes/browser-claude-transport.ts'

import { createLlmModule } from './llm/index.ts'
import { startAssetMaintenanceWorker } from './services/asset-maintenance-worker.ts'
import { DurableProviderUsageOutbox } from './services/provider-usage-outbox.ts'
import { ProviderCallAccounting } from './services/provider-call-accounting.ts'
import { CapabilityRunEventRelay } from './services/capability-run-event-log.ts'
import { getCapabilityDispatcher } from './capability-system/capability-runtime.ts'
import { asCapabilityArguments } from './capability-system/capability-state-resolver.ts'
import {
    AccountAdmissionRuntime,
    assertAccountAdmissionRegistration,
} from './services/account-admission-runtime.ts'
import { AccountRequestContext } from './services/account-request-context.ts'
import { AccountWorkPolicy } from './services/account-work-policy.ts'
import { randomBytes } from 'node:crypto'
import { AgentRunnerDirectory } from './services/agent-runner-directory.ts'
import { configureAccountOrchestrationOptions } from './services/account-orchestration-options.ts'
import { getConfiguredModelProfile } from './services/account-model-profiles.ts'
import { createWorkspaceAgentInventory } from './services/workspace-agent-inventory.ts'
import { AgentRunnerBindings } from './services/agent-runner-bindings.ts'
import { AgentRunnerLifecycle } from './services/agent-runner-lifecycle.ts'
import { AgentRunnerLeaseMonitor } from './services/agent-runner-lease-monitor.ts'
import { AgentRunnerTakeover } from './services/agent-runner-takeover.ts'
import { hostedLaunchQueueMetrics } from './services/agent-runner-queue-metrics.ts'
import { blankConversationProjection } from './llm/agent/conversation-clear-projection.ts'
import { ConversationSessionMaintenance } from './llm/agent/conversation-session-maintenance.ts'
import { ParticipantMcp } from './capability-system/participant-mcp.ts'
import User from './models/user.ts'
import { AgentRunnerExecutionSubscriber } from './services/agent-runner-execution-subscriber.ts'
import { ConversationParticipantExecutionEndpoint } from './llm/agent/conversation-participant-execution-endpoint.ts'
import { catalogResponseModel } from './llm/agent/conversation-response-models.ts'
import {
    installCompositionRuntime,
    startCompositionMaintenance,
} from './capability-system/composition-adapter.ts'
import {
    type CompositionRuntimeFactory,
} from '@lixpi/capability-system/backend'
import { publicChartRoutes } from './routes/chart-registry-routes.ts'
import {
    authenticatedCompositionRoutes,
    publicCompositionRoutes,
} from './routes/composition-routes.ts'
import AiModel from './models/ai-model.ts'
import { ConversationAdapters } from './llm/agent/conversation-adapters.ts'
import { ConversationNatsParticipantCaller } from './llm/agent/conversation-participant-nats.ts'
import {
    createConversationAgentDriver,
    stopConversationGraphHost,
} from './llm/agent/conversation-graph-worker.ts'
import { setRunnerInferenceDriver } from './llm/agent/runner-inference-dispatch.ts'
import {
    type AgentGraphExit,
} from '@lixpi/agent-runtime/wire'
import { AccountDatabaseService } from './services/account-database-service.ts'
import {
    AGENT_CAPABILITY_TIERS,
    CONVERSATION_GRAPH_EXIT_STREAM,
    CONVERSATION_GRAPH_EXIT_SUBJECT,
    getDynamoDbTableStageName,
    type AccountAgentOrchestration,
} from '@lixpi/constants'

import {
    ProviderUsageClient,
    providerUsageOptionsFromEnv,
    type ProviderUsageTransport,
} from '@lixpi/usage-reporter'

const env = process.env

// Production safety check: Prevent LocalAuth0 from being used in non-local environments
if (
    env.ENVIRONMENT !== 'local'
    && env.MOCK_AUTH0 === 'true'
) {
    err('FATAL: LocalAuth0 detected in non-local environment!')
    err(`Environment: ${env.ENVIRONMENT}`)
    err(`AUTH0_DOMAIN: ${env.AUTH0_DOMAIN}`)
    err(`MOCK_AUTH0: ${env.MOCK_AUTH0}`)
    err(`MOCK_AUTH0_DOMAIN: ${env.MOCK_AUTH0_DOMAIN}`)
    err(`MOCK_AUTH0_JWKS_URI: ${env.MOCK_AUTH0_JWKS_URI}`)
    err('LocalAuth0 can only be used when ENVIRONMENT=local')
    process.exit(1)
}

const providerUsageOptions = providerUsageOptionsFromEnv()

if (![undefined, '', 'false', 'true'].includes(env.ACCOUNT_ADMISSION_ENABLED))
    throw new Error('ACCOUNT_ADMISSION_ENABLED must be true or false')

const accountAdmissionEnabled = env.ACCOUNT_ADMISSION_ENABLED === 'true'
const accountAdmissionStream = accountAdmissionEnabled ? env.ACCOUNT_ADMISSION_STREAM : undefined

if (
    accountAdmissionEnabled
    && !accountAdmissionStream
)
    throw new Error('ACCOUNT_ADMISSION_ENABLED=true requires ACCOUNT_ADMISSION_STREAM')

assertAccountAdmissionRegistration(env)

// Set the global DynamoDB service instance to be used across the application for database operations
global.dynamoDBService = new AccountDatabaseService(
    {
        region: env.AWS_REGION,
        ssoProfile: env.AWS_PROFILE,
        ...(env.DYNAMODB_ENDPOINT && { endpoint: env.DYNAMODB_ENDPOINT }), // For local development only
    },
    getDynamoDbTableStageName(
        'ACCOUNT_ADMISSION',
        env.ORG_NAME,
        env.STAGE,
    ),
    {
        [getDynamoDbTableStageName(
            'ORGANIZATIONS_ACCESS_LIST',
            env.ORG_NAME,
            env.STAGE,
        )]: 'userId',
        [getDynamoDbTableStageName(
            'WORKSPACES_ACCESS_LIST',
            env.ORG_NAME,
            env.STAGE,
        )]: 'userId',
        [getDynamoDbTableStageName(
            'ASSETS_ACCESS_LIST',
            env.ORG_NAME,
            env.STAGE,
        )]: 'principalId',
        [getDynamoDbTableStageName(
            'CAPABILITIES_ACCESS_LIST',
            env.ORG_NAME,
            env.STAGE,
        )]: 'principalId',
    },
    new Set(
        [
            'ORGANIZATIONS',
            'WORKSPACES',
            'ASSETS',
            'CAPABILITIES',
            'MEDIA_GENERATION_REQUESTS',
        ].map(
            table => getDynamoDbTableStageName(
                table,
                env.ORG_NAME,
                env.STAGE,
            ),
        ),
    ),
)

// AI models synchronization runs hourly on the NATS NEX execution-engine node
// (services/nex). The API reads the AI_MODELS_LIST table live (model::AiModel
// .getAvailableAiModels) and does not run the sync itself. See
// documentation/platform/deployment/NEX-EXECUTION-ENGINE.md.

const subscriptions = composeApiSubscriptions({
    user: userSubjects,
    'organization-membership': organizationMembershipSubjects,
    'ai-model': aiModelSubjects,
    'ai-interaction': aiInteractionSubjects,
    'media-generation-request': mediaGenerationRequestSubjects,
    'media-descriptor': mediaDescriptorSubjects,
    workspace: workspaceSubjects,
    asset: assetSubjects,
    capability: capabilitySubjects,
    'prompt-reference': promptReferenceSubjects,
    conversation: conversationSubjects,
})

infoStr([`NATS policy schema=${policySchemaVersion} digest=${policyDigest}`])

await NatsRegistrationClient.apply({
    servers: env.NATS_SERVERS!.split(',').map(server => server.trim()),
    password: env.NATS_REGISTRATION_PASSWORD!,
    registration: env.NATS_APPLICATION_REGISTRATION!,
})

const connectApiNats = async () => {
    try {
        return await NATS_Service.init({
            servers: env.NATS_SERVERS,
            name: 'api-server',
            nkeySeed: env.NATS_API_NKEY_SEED,
            initialConnectMaxAttempts: 20,
            userId: 'svc:api',
            // Replication factor for JetStream stores/object-stores. Defaults to 3 (one
            // copy per cluster node) so a single node hiccup can't lose the only copy.
            ...(env.NATS_STREAM_REPLICAS ? { streamReplicas: Number(env.NATS_STREAM_REPLICAS) } : {}),
            middleware: [
                jwtAuthMiddleware, // global middleware, applies to all subscriptions
            ],
            subscriptions,
            requestScope: (data, operation) => AccountRequestContext.runPayload(data, operation),
            publicationGuard: () => AccountRequestContext.assertActive(),
        })
    } catch (error) {
        if (!(error instanceof NatsSubscriptionStartupError))
            throw error

        err(
            `${error.message}. Verify that NATS_APPLICATION_REGISTRATION was signed for this API release and stage. If the grants are stale, regenerate it through the stage configuration save workflow.`,
            error.cause,
        )
        process.exit(1)
    }
}

const apiNatsService = await connectApiNats()

const accountAdmissionRuntime = accountAdmissionStream
    ? new AccountAdmissionRuntime(
        apiNatsService,
        global.dynamoDBService,
        env,
    )
    : undefined

if (accountAdmissionStream)
    await new AccountControlStream(apiNatsService).prepare(
        accountAdmissionStream,
        Number(env.NATS_STREAM_REPLICAS || 3),
    )

await accountAdmissionRuntime?.start()
const accountWorkPolicy = accountAdmissionRuntime ? new AccountWorkPolicy(apiNatsService) : undefined
accountWorkPolicy?.start()

await startAssetMaintenanceWorker(apiNatsService)
new CapabilityRunEventRelay(apiNatsService).start()

canvasCollaboration.start()

// Authorize provider requests and record measured usage over the internal NATS port.
// These service requests carry no browser token and bypass the JWT middleware.
const providerUsageConnection = (await NATS_Service.getInstance())!
const providerUsageTransport: ProviderUsageTransport = {
    request: (
        subject,
        data,
        timeoutMs,
    ) => providerUsageConnection.request(
        subject,
        data,
        timeoutMs,
    ),
}
const providerUsageOutbox = providerUsageOptions.enabled
    ? new DurableProviderUsageOutbox(
        providerUsageConnection,
        providerUsageTransport,
        Number(env.NATS_STREAM_REPLICAS || 3),
    )
    : undefined
await providerUsageOutbox?.prepare()
providerUsageOutbox?.start()
const providerUsage = new ProviderUsageClient(
    providerUsageTransport,
    providerUsageOptions,
    providerUsageOutbox,
)
ProviderCallAccounting.configure(providerUsage)

const agentConfiguration = new AgentConfiguration(process.env)
const conversationRepository = new ConversationRepository()
const runnerDirectory = new AgentRunnerDirectory(
    providerUsageConnection,
    conversationRepository,
    env.NATS_AGENT_RUNNER_ENROLLMENTS,
)
const agentConnection = apiNatsService.getConnection()

if (!agentConnection)
    throw new Error('Agent execution requires the API NATS connection')

const agentDriver = createConversationAgentDriver(agentConnection, runnerDirectory.builtInRunners)
setRunnerInferenceDriver(agentDriver.inference)

const llmModule = createLlmModule({
    natsService: await NATS_Service.getInstance(),
    providerUsage,
})
setPromptReferenceModuleCatalog(llmModule.capabilityModuleCatalog)
installCompositionRuntime(
    llmModule.capabilityModuleCatalog.getExtension<CompositionRuntimeFactory>('workspace-canvas', 'runtime'),
)
await llmModule.seedCapabilities()
const capabilityDispatcher = getCapabilityDispatcher()
setCapabilityRunDispatcher({
    start: async input => ({
        ...await capabilityDispatcher.startDetached({
            capabilityId: input.capabilityId,
            arguments: asCapabilityArguments(input.arguments),
            requester: {
                userId: input.userId,
                workspaceId: input.workspaceId,
                organizationId: input.organizationId,
            },
            origin: input.origin,
            conversationAssetId: input.conversationAssetId,
        }),
        ownerUserId: input.userId,
    }),
    stop: async run => void capabilityDispatcher.stopDetached(run, run.ownerUserId),
})
setLlmModule(llmModule)

runnerDirectory.start()
const runnerBindings = new AgentRunnerBindings(conversationRepository, runnerDirectory.enrollment)
const participantAdapters = new ConversationAdapters(conversationRepository)
const preferenceService = participantAdapters.service()
const codexAccount = createCodexAccountPort({
    runnerId: env.AGENT_NATIVE_SANDBOX_RUNNER_ID,
    directory: runnerDirectory,
    requester: apiNatsService,
})
const claudeTerminal = new RunnerBrowserClaudeTerminal({
    runnerId: env.AGENT_NATIVE_SANDBOX_RUNNER_ID,
    directory: runnerDirectory,
    requester: apiNatsService,
})
configureAccountOrchestrationOptions({
    listLocalModels: runnerDirectory.localModels,
    listProfiles: runnerDirectory.listEnrolledProfiles,
    listLiveProfiles: runnerDirectory.listLiveProfiles,
    workspaceAgentRunnerId: env.AGENT_NATIVE_SANDBOX_RUNNER_ID,
    readWorkspaceAgentInventory: createWorkspaceAgentInventory({
        stage: env.STAGE!,
        runnerId: env.AGENT_NATIVE_SANDBOX_RUNNER_ID,
        directory: runnerDirectory,
        claudeAccount: async actor => await claudeTerminal.account({
            ...actor,
            requestId: randomBytes(32).toString('hex'),
        }),
        codexAccount: async actor => (await codexAccount.account(actor)).state,
    }),
    listTiers: async () => AGENT_CAPABILITY_TIERS.map(
        ({
            id,
            label,
        }) => ({
            id,
            label,
        }),
    ),
    readModelClasses: async userId => ((await getConfiguredModelProfile(userId))?.classes ?? []).map(
        ({
            id,
            label,
        }) => ({
            id,
            label,
        }),
    ),
    authorizeParticipant: ({
        scope,
        userId,
        write,
    }) => preferenceService.authorizeParticipantPreference(
        scope,
        userId,
        write,
    ),
})
const runnerLifecycle = new AgentRunnerLifecycle(
    conversationRepository,
    runnerDirectory,
    providerUsageConnection,
    participantAdapters,
)
const agentWorkspaceConfiguration = createWorkspaceAgentConfiguration(
    conversationRepository,
    participantAdapters,
    runnerLifecycle,
)
configureWorkspaceAgentConfiguration(agentWorkspaceConfiguration)

const loadOrchestrationPreferences = async (userId: string): Promise<AccountAgentOrchestration | undefined> =>
    (await User.get(userId))?.preferences?.orchestration
const runnerTakeover = new AgentRunnerTakeover(
    conversationRepository,
    runnerDirectory,
    preferenceService.sessions,
    loadOrchestrationPreferences,
    participantAdapters.modelProfile,
)
const sessionMaintenance = new ConversationSessionMaintenance(
    conversationRepository,
    {
        preferences: loadOrchestrationPreferences,
        modelProfile: participantAdapters.modelProfile,
        nativeCandidates: (meta, lost) => conversationRuntime.nativeLeadCandidates(meta, lost),
        resolveBinding: runnerBindings.resolve,
        stopInstance: async (
            scope,
            clearState,
            expected,
        ) => (!expected && await conversationRuntime.stopNativeWorker(scope))
            || await runnerLifecycle.stopInstance(
                scope,
                clearState,
                expected,
            ),
        launchTakeover: runnerTakeover.launch,
        launchReplacement: runnerTakeover.launchReplacement,
        blankProjection: blankConversationProjection,
        publish: participantAdapters.publish,
        dispatchScheduled: dueAt => ConversationDispatcher.scheduled(dueAt),
        now: Date.now,
    },
)
const runnerLeaseMonitor = new AgentRunnerLeaseMonitor(
    runnerDirectory,
    conversationRepository,
    providerUsageConnection,
    participantAdapters,
    sessionMaintenance.observe,
)
const runnerExecution = new AgentRunnerExecutionSubscriber(
    providerUsageConnection,
    runnerBindings,
    new ConversationParticipantExecutionEndpoint(
        conversationRepository,
        participantAdapters.service(),
        {
            authorize:participantAdapters.authorize,
            modelProfile: participantAdapters.modelProfile,
            responseModel: modelId => catalogResponseModel(modelId, AiModel.listAiModels),
            publish:participantAdapters.publish,
            dispatchScheduled:dueAt => ConversationDispatcher.scheduled(dueAt),
            heartbeat:sessionMaintenance.heartbeat,
            now:Date.now,
        },
        new ParticipantMcp(
            llmModule.capabilityModuleCatalog,
            conversationRepository,
            participantAdapters.authorize,
            undefined,
            undefined,
            participantAdapters.fileLocks,
            participantAdapters.modelProfile,
        ),
    ),
)

if (runnerDirectory.enabled)
    runnerExecution.start()

const mediaOperations = llmModule.capabilityModuleCatalog.getExtension<ConversationMediaOperations>('media-pipeline', 'operations')
await apiNatsService.ensureJetStreamStream({
    name: CONVERSATION_GRAPH_EXIT_STREAM,
    subjects: [CONVERSATION_GRAPH_EXIT_SUBJECT],
    storage: 'file',
    retention: 'limits',
    max_msgs_per_subject: 1,
    max_age: 30 * 24 * 60 * 60 * 1_000_000_000,
    num_replicas: Number(process.env.NATS_STREAM_REPLICAS || 3),
})

const conversationRuntime: ConversationRuntime = new ConversationRuntime(
    conversationRepository,
    agentConfiguration,
    llmModule.capabilityModuleCatalog,
    providerUsage,
    agentDriver,
    mediaOperations,
    undefined,
    new ConversationNatsParticipantCaller(providerUsageConnection, runnerBindings.resolve),
    runnerLifecycle,
    sessionMaintenance,
    {
        read: async (
            scope,
            nonce,
            executionNonce,
        ) => {
            const receipt = await apiNatsService.getJetStreamMessage<AgentGraphExit>(
                CONVERSATION_GRAPH_EXIT_STREAM,
                { last_by_subj: `${scope}.${nonce}.exit` },
            )

            return receipt?.data.nonce === nonce
                && (executionNonce === undefined || receipt.data.executionNonce === executionNonce)
                && Number.isSafeInteger(receipt.data.exitedAt)
                ? receipt.data.exitedAt
                : undefined
        },
        stop: (
            scope,
            nonce,
            executionNonce,
        ) => stopConversationGraphHost(
            agentConnection,
            scope,
            nonce,
            executionNonce,
        ),
    },
    runnerDirectory.localModels,
)
const conversationDispatcher = new ConversationDispatcher(
    providerUsageConnection,
    conversationRepository,
    job => job.purpose === 'workspace-agent-configuration'
        ? agentWorkspaceConfiguration.dispatch(job)
        : conversationRuntime.execute(job),
)

await conversationDispatcher.start()
const stopCompositionMaintenance = startCompositionMaintenance(reason => err(reason))
runnerLeaseMonitor.start()
hostedLaunchQueueMetrics.start()

// Workspace tree moves, rebalances and subtree deletes left unfinished by a
// stopped process are finished in the background; the API serves requests
// meanwhile, and a request that meets an expired lock finishes it too.
void (async () => {
    try {
        const resumed = await workspaceTreeService().resumeExpiredOperations()

        if (resumed)
            log(`Resumed ${resumed} interrupted workspace tree operations`)
    } catch (error) {
        err('Workspace tree sweep failed:', error)
    }
})()

const app = express()
const httpServer = createServer(app)

if (
    env.VITE_USER_PORTAL_URL
    && URL.canParse(env.VITE_USER_PORTAL_URL)
) {
    const portal = new URL(env.VITE_USER_PORTAL_URL)

    if (portal.protocol === 'https:')
        app.use(
            '/api/browser-codex',
            createBrowserCodexRoutes({
                settingsOrigin: portal.origin,
                stage: env.STAGE!,
                account: codexAccount,
            }),
        )
}

const browserClaudePortal = browserClaudeLocalOrigin(env.VITE_USER_PORTAL_URL)
const browserClaudeWorkspace = browserClaudeLocalOrigin(env.ORIGIN_HOST_URL)
const browserClaudeApi = browserClaudeLocalOrigin(env.API_HOST_URL)

if (
    env.ENVIRONMENT === 'local'
    && browserClaudePortal
    && browserClaudeWorkspace
    && browserClaudeApi
) {
    const {
        router,
        attach,
    } = createBrowserClaudeRoutes({
        apiOrigin: browserClaudeApi,
        settingsOrigin: browserClaudePortal,
        terminal: claudeTerminal,
        origins: new Set([
            browserClaudePortal,
            browserClaudeWorkspace,
        ]),
        stage: env.STAGE!,
    })
    app.use('/api/browser-claude', router)
    attach(httpServer)
}

app.set('trust proxy', true)

// The desktop app saves API downloads by fetching them from web-ui, so the
// attachment's file name has to be readable across origins.
const corsOptions = {
    origin: env.ORIGIN_HOST_URL,
    credentials: true,
    exposedHeaders: ['Content-Disposition'],
}

app.use(
    express.json({ limit: '100mb' }),
)
app.use(
    express.urlencoded({
        limit: '100mb',
        extended: true,
    }),
)
app.use(
    cors(corsOptions),
)
app.use(
    cookieParser(),
)

// Asset upload/import and authorized rendition delivery. The API resolves
// organization-scoped Blobs and supports Range requests for seekable media.
app.use('/api/assets', assetRoutes)
app.use('/api/transient-media', transientMediaRoutes)

// Workspace export routes
app.use('/api/workspaces', workspaceExportRoutes)
app.use('/api/capabilities', capabilityRoutes)
app.use('/api/public/compositions', publicCompositionRoutes)
app.use('/api/compositions', authenticatedCompositionRoutes)
app.use('/api/public/shape-library/compositions/charts', publicChartRoutes)
app.use('/api/provider-verification', providerVerificationRoutes)

// Health check endpoint
app.get('/health-check', (req, res) => {
    // Perform other necessary health checks
    const admission = accountAdmissionRuntime?.status()
    const isHealthy = httpServer.listening
        && (!accountAdmissionRuntime || admission?.ready === true)

    if (isHealthy)
        res.json({
            status: 'healthy',
            services: { httpServer: 'running' },
            accountAdmission: admission ?? { ready: false },
        })
    else
        res.status(503).json({
            status: 'unhealthy',
            services: { httpServer: 'not running' },
        })
})

// Use HTTP server to listen on the specified port instead of the Express app
httpServer.listen(
    3000,
    '0.0.0.0',
    () => {
        infoStr([
            chalk.green('Server is running on: '),
            chalk.blue('http://localhost:3000'),
            '\n\n\n',
        ])
    },
)

// Graceful shutdown (for your application termination handlers)
process.on('SIGINT', async () => {
    stopCompositionMaintenance()
    conversationDispatcher.stop()
    conversationRuntime.stop()
    hostedLaunchQueueMetrics.stop()
    runnerLeaseMonitor.stop()
    runnerDirectory.stop()
    runnerExecution.stop()
    accountWorkPolicy?.stop()
    accountAdmissionRuntime?.stop()
    log('Shutting down...')

    try {
        await llmModule.shutdown()
    } catch (e) {
        err('LLM module shutdown failed:', e)
    }

    await providerUsageOutbox?.stop()
    await await NATS_Service.getInstance()!.drain() // Drains subscriptions and closes connection
    process.exit(0)
})

process.on('SIGTERM', () => {
    stopCompositionMaintenance()
    runnerLeaseMonitor.stop()
    runnerDirectory.stop()
    runnerExecution.stop()
    accountWorkPolicy?.stop()
    accountAdmissionRuntime?.stop()
    log('Nuke request received, shutting down immediately...')
    process.exit(0)
})
