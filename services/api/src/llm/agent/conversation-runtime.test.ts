import { getEventListeners } from 'node:events'
import { AIMessage } from '@langchain/core/messages'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import  { type Message, type MessageCreateParamsNonStreaming, type RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages'
import { type AgentBedrockTransport } from '@lixpi/agent-runtime/bedrock-transport'
import { type ConversationAcknowledgement, type ConversationSubmitRequest, type ConversationTurn, type ConversationMessage, type CanvasCollaborationSnapshot, type ConversationTask } from '@lixpi/constants'
import {
    CapabilityModuleCatalog,
    createWorkspaceCanvasModule,
    mediaPipelineSaveInputSchema,
    type CapabilityModuleDefinition,
    type CapabilityAgentTool,
    type CapabilityAgentExpert,
} from '@lixpi/capability-system/backend'
import {
    ProviderUsageClient,
    type ProviderRequestAuthorizationResult,
} from '@lixpi/usage-reporter'
import { ConversationRepository, conversationPartition, type ConversationDispatch, type ConversationMeta, type ConversationStoredSessionIntent } from './conversation-repository.ts'
import { ConversationService } from './conversation-service.ts'
import { ConversationRuntime } from './conversation-runtime.ts'
import { createInProcessAgentDriver } from './conversation-agent-test-driver.ts'
import {
    type ConversationAgentDriver,
} from './conversation-graph-driver.ts'
import { createConversationAgentDriver } from './conversation-graph-worker.ts'
import { getAgentRunnerCustomerId } from '../../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import { ConversationSessionMaintenance } from './conversation-session-maintenance.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { ConversationOwner } from './conversation-owner.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'
import { ConversationProjector } from './conversation-projector.ts'
import { AgentConfiguration } from './agent-configuration.ts'
import { AgentSkills } from './agent-skills.ts'
import { AgentContext } from './agent-context.ts'
import { AgentContextBoundary } from './agent-context-boundary.ts'
import {
    AgentExecutionScope,
    agentArtifactEditKey,
} from './agent-execution-scope.ts'
import AssetModel from '../../models/asset.ts'
import { canvasCollaboration } from '../../services/canvas-collaboration.ts'
import { canvasHandoffAccess } from '../../capability-system/canvas-handoff-adapter.ts'
import { canvasAgentAccess } from '../../capability-system/canvas-agent-adapter.ts'
import { workspaceArtifactToolPorts } from '../../capability-system/workspace-artifact-tool-adapter.ts'
import { workspaceArtifacts } from '../../services/workspace-artifacts.ts'
import { currentCanvasId } from '../../services/workspace-canvas-scope.ts'
import { capabilityArtifactBackendRegistry } from '../../capability-system/capability-artifacts.ts'
import  { type ConversationMediaOperations } from './agent-pending-tools.ts'

const fixture = vi.hoisted(() => ({
    respond: vi.fn(),
    afterStreamBlock: vi.fn(),
    resolveReferences: vi.fn(),
    verifyHumanAction: vi.fn(),
    services: new WeakMap<object, ConversationService>(),
    modelProfiles: new Map<string, unknown>(),
    profile: {
        provider: 'anthropic',
        model: 'test-model',
        modelVersion: 'test-version',
        contextWindow: 100_000,
        maxCompletionSize: 4096,
        modalities: [{ modality: 'text' }],
        inferenceProviderCalledByThePlatform: 'aws-bedrock',
        inferenceProviders: { 'aws-bedrock': {
            isCalledByThePlatform: true,
            pricing: { text: { tiers: { default: {
                prompt: '1',
                completion: '2',
            } } } },
        } },
        inferenceCapabilities: {
            thinkingMode: 'none',
            supportsSystemPrompt: true,
            supportedInputKinds: ['document-text'],
            supportsTemperature: false,
            requiresClosedJsonSchema: false,
        },
    },
    authorize: async (workspaceId: string, userId: string) => ({
        organizationId: 'org',
        workspaceId,
        userId,
        fences: [],
    }),
}))

vi.mock('../../models/ai-model.ts', () => ({ default: {
    getAvailableAiModels: async () => ({
        defaultModels: { reasoning: 'anthropic:test-model' },
        models: [...fixture.modelProfiles.values()],
    }),
    getAiModel: async ({
        provider,
        model,
    }: {
        provider: string
        model: string
    }) => fixture.modelProfiles.get(`${provider}:${model}`),
} }))
vi.mock('@lixpi/agent-runtime/bedrock-inference', () => ({ bedrockInference: {
    isEnabledFor: () => true,
    resolveModelId: async () => 'test-version',
} }))
// These workspaces have no sub-workspaces, so the delegation outline is empty.
vi.mock('../../services/workspace-tree.ts', () => ({
    workspaceTreeRepository: () => ({
        readNavigationFences: async (organizationIds: string[]) => new Map(organizationIds.map(organizationId => [organizationId, {
            locked: false,
            revisionId: 'navigation-1',
        }])),
        listChildRows: async () => [],
        getWorkspaceMetas: async () => [],
    }),
    workspaceAccessResolver: () => ({}),
}))
vi.mock('../../models/capability.ts', async importOriginal => ({
    ...await importOriginal<typeof import('../../models/capability.ts')>(),
    getAuthorizedCapabilityRecords: async () => new Map([
        ['global.test-runtime', {}],
        ['global.workspace-canvas', {}],
    ]),
}))
vi.mock('./conversation-adapters.ts', () => ({ ConversationAdapters: class {
    constructor(private readonly repository: ConversationRepository) {}
    service = () => fixture.services.get(this.repository)!
    authorize = fixture.authorize
    publish = async () => {}
    resolveReferences = fixture.resolveReferences
} }))

const transport: AgentBedrockTransport = {
    create: async request => await fixture.respond(request),
    stream: request => {
        let reply: Message

        return {
            async *[Symbol.asyncIterator]() {
                reply = await fixture.respond(request)
                yield {
                    type: 'message_start',
                    message: {
                        ...reply,
                        content: [],
                    },
                } as RawMessageStreamEvent

                for (const [index, block] of reply.content.entries()) {
                    if (block.type === 'text')
                        yield {
                            type: 'content_block_delta',
                            index,
                            delta: {
                                type: 'text_delta',
                                text: block.text,
                            },
                        } as RawMessageStreamEvent
                    else
                        yield {
                            type: 'content_block_start',
                            index,
                            content_block: block,
                        } as RawMessageStreamEvent

                    await fixture.afterStreamBlock(request, index)
                }

                yield {
                    type: 'message_delta',
                    delta: {
                        stop_reason: reply.stop_reason,
                        stop_sequence: null,
                    },
                    usage: reply.usage,
                } as RawMessageStreamEvent
                yield { type: 'message_stop' } as RawMessageStreamEvent
            },
            finalMessage: async () => reply,
        }
    },
}

const response = (content: Message['content']): Message => ({
    id: `reply-${fixture.respond.mock.calls.length}`,
    type: 'message',
    role: 'assistant',
    model: 'test-version',
    content,
    stop_reason: content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
        input_tokens: 10,
        output_tokens: 20,
    },
} as Message)
const answer = (text = 'Hello.'): Message => response([{
    type: 'text',
    text,
}])
const ask = (question: string): Message => response([{
    type: 'tool_use',
    id: 'question',
    name: 'request_user_input',
    input: { question },
}])

const runtimeFixture = async (tools: CapabilityAgentTool[] = [], operations?: ConversationMediaOperations, limits: Record<string, string> = {}, families: ReturnType<CapabilityModuleCatalog['listOperationFamilies']> = [], experts: CapabilityAgentExpert[] = [], installed?: CapabilityModuleDefinition) => {
    const database = new AtomicConversationTestDatabase()
    database.pageSize = 100
    const repository = new ConversationRepository(database as unknown as ConstructorParameters<typeof ConversationRepository>[0], 'Conversations')
    let id = 0
    const service = new ConversationService(repository, {
        authorize: fixture.authorize,
        verifyHumanAction: fixture.verifyHumanAction,
        resolveReferences: async () => [],
        activate: async (_meta, writes) => await repository.commit(writes),
        publish: async () => {},
        dispatchScheduled: () => {},
        now: Date.now,
        createId: () => `turn-${++id}`,
    })
    fixture.services.set(repository, service)
    const initial = await service.create({
        protocolVersion: 1,
        workspaceId: 'workspace',
        clientConversationId: 'draft',
    }, 'user')
    const partition = conversationPartition('org', initial.conversationAssetId)
    const metrics = {
        enabled: true,
        authorizeRequest: vi.fn(async (_request: Parameters<ProviderUsageClient['authorizeRequest']>[0]): Promise<ProviderRequestAuthorizationResult> => ({
            authorized: true,
            authorizationId: `authorization-${id}`,
        })),
        recordUsage: vi.fn(async () => {}),
        completeRequest: vi.fn(async () => {}),
    }
    const catalog = new CapabilityModuleCatalog()

    if (installed)
        catalog.registerModule(installed)

    if (
        tools.length
        || families.length
        || experts.length
    )
        catalog.registerModule({
            moduleId: 'test-runtime',
            name: 'Test runtime',
            normalizedName: 'test runtime',
            summary: 'Operations used by runtime tests.',
            tags: ['test'],
            descriptionSheet: {
                purpose: 'Exercise tools through the conversation runtime.',
                expectedInputs: [{
                    name: 'Instruction',
                    requirement: 'required',
                    accepts: ['prompt'],
                    description: 'The accepted conversation instruction.',
                }],
                bestResults: ['Use a known test instruction.'],
                limitations: ['Synthetic tools.'],
                executionCharacteristics: {
                    cost: 'low',
                    latency: 'low',
                    summary: 'Runs against synthetic fixtures.',
                },
            },
            entry: {
                capabilityId: 'global.test-runtime',
                kind: 'tool',
            },
            tools: [{
                kind: 'tool',
                capabilityId: 'global.test-runtime',
                registerActions: () => {},
                seed: async () => {},
            }],
            skills: [],
            agentEntries: [...tools.map(tool => ({
                ...tool,
                kind: 'tool' as const,
            })), ...experts],
            operationFamilies: families,
        })

    const createRuntime = (
        maintenance?: ConversationSessionMaintenance,
        configuration = limits,
        agentDriver = createInProcessAgentDriver(transport),
        readLocalModels?: ConstructorParameters<typeof ConversationRuntime>[11],
    ) => new ConversationRuntime(
        repository,
        new AgentConfiguration({ ...configuration }),
        catalog,
        metrics as unknown as ProviderUsageClient,
        agentDriver,
        operations,
        undefined,
        undefined,
        undefined,
        maintenance,
        undefined,
        readLocalModels,
    )
    const runtime = createRuntime()
    const request = (clientMessageId: string, text = 'hi', patch: Partial<ConversationSubmitRequest> = {}): ConversationSubmitRequest => ({
        protocolVersion: 1,
        workspaceId: 'workspace',
        conversationAssetId: initial.conversationAssetId,
        clientMessageId,
        fragment: {
            type: 'aiUserMessage',
            content: [{
                type: 'paragraph',
                content: [{
                    type: 'text',
                    text,
                }],
            }],
        },
        references: [],
        settingsRevision: 1,
        ...patch,
    })
    const dispatch = async (receipt: ConversationAcknowledgement): Promise<ConversationDispatch> => {
        if (receipt.status === 'rejected')
            throw new Error(receipt.error.code)

        return (await repository.read<ConversationDispatch>(partition, `DISPATCH#${receipt.turnId}`))!
    }

    return {
        database,
        repository,
        service,
        runtime,
        createRuntime,
        partition,
        metrics,
        request,
        dispatch,
        meta: async () => (await repository.read<ConversationMeta>(partition, 'META'))!,
    }
}

beforeEach(() => {
    fixture.modelProfiles.clear()
    fixture.modelProfiles.set('anthropic:test-model', fixture.profile)
    fixture.respond.mockReset()
    fixture.afterStreamBlock.mockReset()
    fixture.resolveReferences.mockReset().mockResolvedValue([])
    fixture.verifyHumanAction.mockReset().mockResolvedValue(undefined)
    vi.spyOn(ConversationProjector.prototype, 'project').mockResolvedValue()
    vi.spyOn(AgentSkills.prototype, 'load').mockResolvedValue(new Map())
    vi.spyOn(AgentSkills.prototype, 'assertCurrent').mockResolvedValue()
})

afterEach(() => vi.restoreAllMocks())

describe('conversation runtime with durable ownership and checkpoints', { timeout: 20_000 }, () => {
    it('assigns a distinct tool-free composition reviewer using only the accepted proposal and human intent', async () => {
        const instruction = 'Publish the fixture in this workspace.'
        const execute = vi.fn(async () => {
            const execution = AgentExecutionScope.current()
            expect(execution.compositionIntent).toBe(instruction)
            const review = await execution.reviewComposition?.({
                id: 'review-fixture',
                workspaceId: 'workspace',
                requester: 'requesting-agent',
                attempt: 'attempt',
                originalIntent: instruction,
                policy: {
                    workspaceId: 'workspace',
                    revision: 1,
                    mode: 'review',
                },
                change: {
                    action: 'publish',
                    entryId: 'fixture/service',
                    revisions: [1],
                    audience: { kind: 'workspace' },
                    details: { knownDependencies: [] },
                },
            })
            expect(review).toMatchObject({
                reviewer: 'lixpi-composition-review:review-fixture',
                readOnly: true,
                proposalId: 'review-fixture',
                decision: 'approve',
            })

            return review
        })
        const test = await runtimeFixture([{
            name: 'review_composition_fixture',
            description: 'Review a fixture composition',
            intent: 'execute',
            operationFamilies: [],
            schema: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
            execute,
        }])
        fixture.respond.mockImplementationOnce(async () => response([{
            type: 'tool_use',
            id: 'review-fixture-call',
            name: 'review_composition_fixture',
            input: {},
        }]))
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.system)).toContain('independent Lixpi reviewer')
            expect(JSON.stringify(request.messages)).toContain('fixture/service')
            expect(JSON.stringify(request.messages)).toContain(instruction)
            expect(request.tools ?? []).toEqual([])

            return answer(JSON.stringify({
                decision: 'approve',
                reasons: 'The exact workspace audience matches the human instruction.',
            }))
        })
        fixture.respond.mockImplementation(async () => answer('Review recorded.'))
        const job = await test.dispatch(await test.service.submit(test.request('composition-review', instruction), 'user'))
        expect(await test.runtime.execute(job)).toBe('done')
        expect(execute).toHaveBeenCalledOnce()
        expect((await test.meta()).run?.state).toBe('completed')
    })

    it('defers an unavailable runner for 30 seconds without submitting a model request', async () => {
        const test = await runtimeFixture()
        const select = vi.fn(async () => [])
        const connection = {
            request: vi.fn(),
            publish: vi.fn(),
            subscribe: vi.fn(),
        }
        const driver = createConversationAgentDriver(
            connection as unknown as Parameters<typeof createConversationAgentDriver>[0],
            select,
        )
        const runtime = test.createRuntime(undefined, {}, driver)
        const accepted = await test.service.submit(test.request('no-runner'), 'user')
        const dispatch = await test.dispatch(accepted)
        const startedAt = Date.now()
        const result = await runtime.execute(dispatch)
        const finishedAt = Date.now()

        expect(result).toEqual({ retryAt: expect.any(Number) })

        if (typeof result !== 'object')
            throw new Error('Expected a scheduled retry')

        expect(result.retryAt).toBeGreaterThanOrEqual(startedAt + 30_000)
        expect(result.retryAt).toBeLessThanOrEqual(finishedAt + 30_000)
        expect((await test.meta()).run).toMatchObject({
            turnId: dispatch.turnId,
            state: 'running',
            budget: { modelCalls: 0 },
        })
        expect(select).toHaveBeenCalledOnce()
        expect(connection.request).not.toHaveBeenCalled()
        expect(connection.publish).not.toHaveBeenCalled()
        expect(connection.subscribe).not.toHaveBeenCalled()
        expect(test.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(fixture.respond).not.toHaveBeenCalled()
        expect((await test.repository.query(test.partition, 'MODEL#')).items).toHaveLength(0)
    })

    it('registers native session child requests and delegates from the owning ordinary turn', async () => {
        const test = await runtimeFixture()
        let step = 0
        let participantRef = ''
        let launchResult = ''
        fixture.respond.mockImplementation(async request => {
            step++

            if (step === 1) {
                expect(request.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([
                    'request_session_child', 'delegate', 'list_session_work', 'read_session_report',
                ]))

                return response([{
                    type: 'tool_use',
                    id: 'launch-session-child',
                    name: 'request_session_child',
                    input: {
                        harness: 'codex',
                        displayName: 'Helper',
                    },
                }])
            }

            if (step === 2) {
                const toolResults = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'tool_result')
                const launch = toolResults.find(result => result.tool_use_id === 'launch-session-child')
                launchResult = String(launch?.content)
                const result = JSON.parse(launchResult)
                expect(result).toMatchObject({ participantRef: expect.stringMatching(/^child_/u) })
                participantRef = result.participantRef

                return response([{
                    type: 'tool_use',
                    id: 'delegate-session-work',
                    name: 'delegate',
                    input: {
                        destination: 'session',
                        destinationId: participantRef,
                        instruction: 'Review the draft.',
                        parameters: {
                            tierBand: {
                                minTierId: 'terra',
                                maxTierId: 'terra',
                            },
                            classificationReason: 'Bounded document review.',
                        },
                    },
                }])
            }

            return answer()
        })
        const receipt = await test.service.submit(test.request('native-peer'), 'user')
        await test.runtime.execute(await test.dispatch(receipt))
        expect(participantRef, JSON.stringify({
            step,
            launchResult,
            run: (await test.meta()).run,
        })).toMatch(/^child_/u)
        const { items } = await test.repository.query<ConversationStoredSessionIntent>(test.partition, 'SESSION_INTENT#')
        expect(items.filter(item => item.participantId === participantRef)).toHaveLength(2)
        const taskRows = await test.repository.query<ConversationTask>(test.partition, 'TASK#')
        expect(taskRows.items).toMatchObject([{
            assigneeParticipantId: participantRef,
            delegatorParticipantId: 'lixpi',
            sourceTurnId: receipt.status === 'accepted' ? receipt.turnId : undefined,
            instruction: 'Review the draft.',
        }])
        expect((await test.repository.query(test.partition, 'DELEGATION_INTERACTION#')).items).toEqual(expect.arrayContaining([
            expect.objectContaining({
                destination: 'session',
                destinationId: participantRef,
                state: 'assigned',
            }),
            expect.objectContaining({
                destination: 'session',
                destinationId: participantRef,
                state: 'pending',
                taskId: taskRows.items[0]?.taskId,
            }),
        ]))
    })


    it('returns renewal timers and admission abort listeners to baseline after repeated Close and Clear', async () => {
        vi.useFakeTimers()
        const admission = new AbortController()
        const resources = {
            signal: admission.signal,
            assertActive: () => admission.signal.throwIfAborted(),
        } as ReturnType<typeof AccountRequestContext.current>
        const current = vi.spyOn(AccountRequestContext, 'current').mockReturnValue(resources)
        const baselineTimers = vi.getTimerCount()
        const baselineListeners = getEventListeners(admission.signal, 'abort').length
        let peakListeners = 0
        let peakTimers = 0

        try {
            for (let cycle = 0; cycle < 6; cycle++) {
                const test = await runtimeFixture()
                const runtime = test.createRuntime(new ConversationSessionMaintenance(test.repository, {
                    preferences: vi.fn(),
                    resolveBinding: vi.fn(),
                    stopInstance: vi.fn(async () => ({ status: 'delivered' as const })),
                    blankProjection: vi.fn(async () => 1),
                    publish: async () => {},
                    dispatchScheduled: () => {},
                    now: Date.now,
                }))
                const response = Promise.withResolvers<Message>()
                const responseStarted = Promise.withResolvers<void>()
                fixture.respond.mockReset().mockImplementation(() => {
                    responseStarted.resolve()

                    return response.promise
                })
                const request = test.request(`teardown-${cycle}`)
                const receipt = await test.service.submit(request, 'user')
                const job = await test.dispatch(receipt)
                const running = (async () => {
                    try {
                        await runtime.execute(job)
                    } catch (error) {
                        return error
                    }
                })()
                const kind = cycle % 2 === 0 ? 'terminate' : 'clear'
                const scope = {
                    protocolVersion: 1 as const,
                    workspaceId: request.workspaceId,
                    conversationAssetId: request.conversationAssetId,
                    sessionGeneration: 1,
                }
                let terminal: ConversationDispatch | undefined
                let outcome: unknown

                try {
                    await Promise.race([
                        responseStarted.promise,
                        running.then(outcome => {
                            throw new Error('The run ended before starting its provider call.', { cause: outcome })
                        }),
                    ])
                    expect(fixture.respond).toHaveBeenCalledOnce()
                    peakListeners = Math.max(peakListeners, getEventListeners(admission.signal, 'abort').length)
                    peakTimers = Math.max(peakTimers, vi.getTimerCount())
                    await expect(test.service.session({
                        ...scope,
                        commandId: `terminal-${cycle}`,
                        command: { kind },
                    }, 'user')).resolves.toMatchObject({ status: 'accepted' })
                    const { items } = await test.repository.query<ConversationDispatch>(test.partition, 'DISPATCH#intent-')
                    expect(items).toHaveLength(1)
                    terminal = items[0]!
                    expect(await runtime.execute(terminal)).toBe('defer')
                } finally {
                    response.resolve(answer('Response after teardown'))
                    outcome = await running
                }

                expect(outcome).toMatchObject({ message: 'CONVERSATION_SESSION_CLOSED' })
                expect(await runtime.execute(terminal!)).toBe('done')
                expect(await test.service.sessionStatus(scope, 'user')).toMatchObject({
                    lifecycle: kind === 'clear' ? 'cleared' : 'closed',
                })
                expect(getEventListeners(admission.signal, 'abort')).toHaveLength(baselineListeners)
                expect(vi.getTimerCount()).toBe(baselineTimers)
            }

            expect(peakListeners).toBe(baselineListeners + 1)
            expect(peakTimers).toBe(baselineTimers + 2)
        } finally {
            current.mockRestore()
            vi.useRealTimers()
        }
    }, 30_000)

    it('projects the first provider chunk and a short timed tail before the provider finishes', async () => {
        const first = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        const firstProjection = Promise.withResolvers<void>()
        const tailProjection = Promise.withResolvers<void>()
        const chunks = ['Hello', ' there']
        fixture.respond.mockImplementation(async () => response(chunks.map(text => ({
            type: 'text',
            text,
        }))))
        fixture.afterStreamBlock.mockImplementation(async (_request: MessageCreateParamsNonStreaming, index: number) => void (await (index === 0 ? first.promise : finish.promise)))
        const test = await runtimeFixture()
        const projected: string[] = []
        vi.mocked(ConversationProjector.prototype.project).mockImplementation(async () => {
            const { items } = await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')
            const partial = items.find(message => message.role === 'assistant' && !message.complete)

            if (partial) {
                projected.push(partial.text)

                if (partial.text === 'Hello')
                    firstProjection.resolve()
                else if (partial.text === 'Hello there')
                    tailProjection.resolve()
            }
        })
        const accepted = await test.service.submit(test.request('streaming'), 'user')
        const run = test.runtime.execute(await test.dispatch(accepted))
        const ended = (async () => {
            await run

            throw new Error('The run ended before projecting its response.')
        })()

        try {
            await Promise.race([firstProjection.promise, ended])
            expect(projected).toEqual(['Hello'])
            expect((await test.meta()).run?.state).toBe('running')

            first.resolve()
            await Promise.race([tailProjection.promise, ended])
            expect(projected).toEqual(['Hello', 'Hello there'])
            expect((await test.meta()).run?.state).toBe('running')
        } finally {
            first.resolve()
            finish.resolve()
            await run
        }

        expect((await test.meta()).run?.state).toBe('completed')
    }, 15_000)

    it('rejects an unavailable explicit model without substituting the configured default', async () => {
        fixture.respond.mockImplementation(async () => answer())
        const test = await runtimeFixture()
        const request = test.request('message')
        const models = {
            reasoningModelIds: ['OpenAI:gpt-5.6-terra' as const],
            imageModelIds: [],
            videoModelIds: [],
        }
        const settings = await test.service.settings(
            {
                protocolVersion: request.protocolVersion,
                workspaceId: request.workspaceId,
                conversationAssetId: request.conversationAssetId,
                expectedRevision: request.settingsRevision,
                patch: { models },
            },
            'user',
        )
        request.settingsRevision = settings.settingsRevision
        const accepted = await test.service.submit(
            request,
            'user',
        )
        const job = await test.dispatch(accepted)

        expect(await test.runtime.execute(job)).toBe('done')
        expect((await test.meta()).settings.models).toEqual(models)
        expect((await test.meta()).run?.state).toBe('failed')
        expect(test.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(fixture.respond).not.toHaveBeenCalled()
    })

    it.each([
        {
            endpoint: 'openai',
            route: 'openai',
            resolvedModelId: 'gpt-5.6-terra',
        },
        {
            endpoint: 'aws-bedrock',
            route: 'openai-bedrock',
            resolvedModelId: 'us.openai.gpt-5.6-terra',
        },
    ])('uses the saved OpenAI model and pins its exact $endpoint endpoint', async ({
        endpoint,
        route,
        resolvedModelId,
    }) => {
        const test = await runtimeFixture()
        const modelId = 'OpenAI:gpt-5.6-terra' as const
        const reasoningMode = endpoint === 'openai' ? 'pro' : undefined
        fixture.modelProfiles.set(modelId, {
            ...fixture.profile,
            provider: 'OpenAI',
            model: 'gpt-5.6-terra',
            modelVersion: 'gpt-5.6-terra',
            title: 'GPT-5.6 Terra',
            shortTitle: 'Terra',
            iconName: 'gptIcon',
            colorIconName: 'gptColorIcon',
            inferenceProviderCalledByThePlatform: endpoint,
            inferenceProviders: { [endpoint]: {
                ...fixture.profile.inferenceProviders['aws-bedrock'],
                ...(endpoint === 'aws-bedrock' && { providerReportedFacts: {
                    invokedThroughInferenceProfile: true,
                    modelIdToInvoke: resolvedModelId,
                } }),
            } },
            reasoningGenerationControls: [
                {
                    key: 'reasoningEffort',
                    options: [{ value: 'low' }],
                },
                {
                    key: 'reasoningVerbosity',
                    options: [{ value: 'high' }],
                },
                ...(reasoningMode ? [{
                    key: 'reasoningMode',
                    options: [{ value: 'pro' }],
                }] : []),
            ],
        })
        const graph = vi.fn<ConversationAgentDriver['graph']>(async (_invocation, authority) => {
            expect(authority.model.spec).toMatchObject({
                route,
                profile: {
                    modelVersion: 'gpt-5.6-terra',
                    inferenceProviderCalledByThePlatform: endpoint,
                },
                reasoningEffort: 'low',
                reasoningVerbosity: 'high',
                ...(reasoningMode && { reasoningMode }),
            })

            if (!reasoningMode)
                expect(authority.model.spec).not.toHaveProperty('reasoningMode')

            expect(await authority.model.route.read()).toBe(resolvedModelId)
            await expect(authority.model.route.pin('wrong-model')).rejects.toThrow('AGENT_MODEL_ROUTE_INVALID')
            const begun = await authority.model.calls.begin({
                modelId: authority.model.spec.profile.modelVersion,
                requestKey: 'request',
                estimatedUnits: 4100,
            })

            if (begun.status !== 'submitted')
                throw new Error('Expected a new call receipt')

            authority.model.calls.observe(begun.call, { promptTokens: 7 }, 'openai-request')
            await authority.model.calls.complete(begun.call, { text: 'OpenAI response' })

            return [new AIMessage('OpenAI response')]
        })
        const runtime = test.createRuntime(undefined, {}, {
            ...createInProcessAgentDriver(transport),
            graph,
        })
        const request = test.request('message')
        const settings = await test.service.settings({
            protocolVersion: request.protocolVersion,
            workspaceId: request.workspaceId,
            conversationAssetId: request.conversationAssetId,
            expectedRevision: request.settingsRevision,
            patch: { models: {
                reasoningModelIds: [modelId],
                imageModelIds: [],
                videoModelIds: [],
                reasoningOptions: { configGroups: [{
                    groupId: 'openai',
                    modelIds: [modelId],
                    values: {
                        reasoningEffort: 'low',
                        reasoningVerbosity: 'high',
                        ...(reasoningMode && { reasoningMode }),
                    },
                }] },
            } },
        }, 'user')
        request.settingsRevision = settings.settingsRevision
        const accepted = await test.service.submit(request, 'user')

        expect(await runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(graph).toHaveBeenCalledTimes(1)
        expect(test.metrics.authorizeRequest).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.6-terra' }))
        expect(fixture.respond).not.toHaveBeenCalled()
        const { items } = await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')
        expect(items.find(message => message.role === 'assistant')?.responseMetadata).toEqual({
            harness: 'lixpi',
            provider: 'OpenAI',
            modelId: 'gpt-5.6-terra',
            modelTitle: 'GPT-5.6 Terra',
            modelShortTitle: 'Terra',
            iconName: 'gptColorIcon',
            reasoningEffort: 'low',
            reasoningVerbosity: 'high',
            ...(reasoningMode && { reasoningMode }),
        })
    })

    it.each([true, false])('uses the explicit local route only for its accepted account: %s', async authorized => {
        const test = await runtimeFixture()
        const modelId = 'local:my-runner/chat' as const
        const route = `local-${'a'.repeat(48)}`
        const readLocalModels = vi.fn(async () => [{
            modelId,
            route,
            revision: 'a'.repeat(64),
            title: 'My local model',
            contextWindow: 24_000,
            maxCompletionTokens: 2048,
            supportsImages: false,
        }])
        const graph = vi.fn<ConversationAgentDriver['graph']>(async (invocation, authority) => {
            expect(invocation.authority.customerId).toBe(getAgentRunnerCustomerId('verified-account'))
            expect(authority.model.spec).toMatchObject({
                route,
                profile: { modelVersion: modelId },
            })
            expect((await test.repository.read(test.partition, 'MODEL_PROFILE#turn-1'))).toBeDefined()
            const begun = await authority.model.calls.begin({
                modelId,
                requestKey: 'request',
                estimatedUnits: 100,
            })

            if (begun.status !== 'submitted')
                throw new Error('Expected a new call receipt')

            authority.model.calls.observe(begun.call, { promptTokens: 7 }, 'local-request')
            await authority.model.calls.complete(begun.call, { text: 'Local response' })

            return [new AIMessage('Local response')]
        })
        const runtime = test.createRuntime(undefined, {}, {
            ...createInProcessAgentDriver(transport),
            graph,
        }, readLocalModels)
        const request = test.request('message')
        const settings = await test.service.settings({
            protocolVersion: request.protocolVersion,
            workspaceId: request.workspaceId,
            conversationAssetId: request.conversationAssetId,
            expectedRevision: request.settingsRevision,
            patch: { models: {
                reasoningModelIds: [modelId],
                imageModelIds: [],
                videoModelIds: [],
            } },
        }, 'user')
        request.settingsRevision = settings.settingsRevision
        const accepted = await test.service.submit(request, 'user')
        const job = await test.dispatch(accepted)

        const stored = {
            ...job,
            account: {
                identityKey: 'stale-hosted-account',
                issuer: 'https://old-auth.test',
                subject: 'user',
                epoch: 1,
                personalOrganizationId: 'org',
                tokenExpiresAt: Date.now() + 60_000,
            },
        }
        const identity = authorized ? {
            identityKey: 'verified-account',
            subject: 'user',
        } : undefined

        expect(await RunnerAccountIdentity.run(identity, () => runtime.execute(stored))).toBe('done')
        expect((await test.meta()).run?.state).toBe(authorized ? 'completed' : 'failed')
        expect(graph).toHaveBeenCalledTimes(authorized ? 1 : 0)
        expect(readLocalModels).toHaveBeenCalledTimes(authorized ? 1 : 0)

        if (authorized) {
            expect(readLocalModels).toHaveBeenCalledWith(getAgentRunnerCustomerId('verified-account'))
            const { items } = await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')
            expect(items.find(message => message.role === 'assistant')?.responseMetadata).toEqual({
                harness: 'lixpi',
                modelId,
                modelTitle: 'My local model',
            })
        }

        expect(fixture.respond).not.toHaveBeenCalled()
        expect(test.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(test.metrics.recordUsage).not.toHaveBeenCalled()
    })

    it('inspects a discovered saved plan and runs its registered local operations from the accepted instruction', async () => {
        const instruction = 'Run the saved Blue hold pipeline now and export its MP4. Local assembly and export only; no AI image, audio or video generation.'
        const discover = vi.spyOn(AgentContext.prototype, 'discover').mockResolvedValue({
            items: [{
                assetId: 'blue-pipeline',
                title: 'Blue hold',
                category: 'pipeline',
                revision: 5,
            }],
        })
        const assertReadTarget = vi.spyOn(AgentContext.prototype, 'assertReadTarget').mockImplementation(async assetId => {
            if (
                !discover.mock.calls.length
                || assetId !== 'blue-pipeline'
            )
                throw new Error('AGENT_READ_TARGET_NOT_IN_CONTEXT')
        })
        const submit = vi.fn(async () => {
            await AgentExecutionScope.authorize('execute', ['sequence-edit', 'sequence-export'], ['blue-pipeline'])

            return {
                status: 'completed',
                sources: [],
            }
        })
        const test = await runtimeFixture([{
            name: 'submit_pipeline',
            description: 'Run an authorized saved pipeline.',
            intent: 'execute',
            operationFamilies: [],
            schema: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
            execute: submit,
        }], undefined, {}, [
            {
                family: 'sequence-edit',
                description: 'Create or edit a local sequence using existing media.',
                operationKeys: ['sequence.create', 'sequence.revise'],
            },
            {
                family: 'sequence-export',
                description: 'Render a local sequence to MP4.',
                operationKeys: ['sequence.export'],
            },
        ])
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(request.messages[0].role).toBe('user')
            expect(JSON.stringify(request.messages[0].content)).toContain(instruction)
            expect(request.tools?.map(tool => tool.name)).toContain('discover_workspace')

            return response([{
                type: 'tool_use',
                id: 'discover-plan',
                name: 'discover_workspace',
                input: { query: 'Blue hold' },
            }])
        })
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.messages)).toContain('blue-pipeline')

            return response([{
                type: 'tool_use',
                id: 'submit',
                name: 'submit_pipeline',
                input: {},
            }])
        })
        fixture.respond.mockImplementation(async () => answer('The saved plan was run.'))
        const meta = await test.meta()
        await test.service.settings({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: meta.conversationAssetId,
            expectedRevision: 1,
            patch: { contextMode: 'discovery' },
        }, 'user')
        const accepted = await test.service.submit(test.request('run-blue', instruction, { settingsRevision: 2 }), 'user')
        const job = await test.dispatch(accepted)
        expect(await test.runtime.execute(job)).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(submit).toHaveBeenCalledOnce()
        expect(assertReadTarget).toHaveBeenCalledWith('blue-pipeline')
        expect(await test.repository.read(test.partition, `INTENT#${job.turnId}`)).toBeUndefined()
    })

    it.each([false, true])('finishes an admitted Artifact edit at the next model boundary, replacement owner: %s', async recover => {
        const source = {
            assetId: 'discovered-sequence',
            role: 'artifact' as const,
            revision: 1,
            documentVersion: 1,
            blobHash: 'old-document',
            acquiredBy: 'discovery' as const,
            relationshipPath: ['discovered-sequence'],
        }
        let pointer = source
        vi.spyOn(AssetModel, 'get').mockResolvedValue({
            assetId: source.assetId,
            organizationId: 'org',
            artifact: { artifactTypeId: 'test-sequence' },
        } as never)
        vi.spyOn(capabilityArtifactBackendRegistry, 'get').mockReturnValue({ shared: {} } as never)
        vi.spyOn(AgentContext.prototype, 'pinned').mockResolvedValue('Admitted sequence context.')
        fixture.resolveReferences.mockImplementation(async (_access, references) => references.map(reference => ({
            ...reference,
            revision: pointer.revision,
            documentVersion: pointer.documentVersion,
            blobHash: pointer.blobHash,
        })))
        const execute = vi.fn(async () => {
            const scope = await AgentExecutionScope.authorize('execute', ['sequence-edit'], [source.assetId])
            await test.repository.commit([
                ...await scope.owner.fences(scope.continuationEpoch),
                test.repository.put(
                    test.partition,
                    agentArtifactEditKey(scope.turn.turnId, source.assetId, 1),
                    {
                        previous: {
                            version: 1,
                            blobHash: source.blobHash,
                        },
                        next: {
                            version: 2,
                            blobHash: 'edited-document',
                        },
                    },
                ),
            ])
            pointer = {
                ...source,
                revision: 2,
                documentVersion: 2,
                blobHash: 'edited-document',
            }

            return {
                status: 'completed',
                data: { editedRevision: 2 },
                sources: [],
            }
        })
        const test = await runtimeFixture([{
            name: 'edit_admitted_sequence',
            description: 'Edit an admitted sequence.',
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        }])
        const meta = await test.meta()
        await test.service.settings({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: meta.conversationAssetId,
            expectedRevision: 1,
            patch: { contextMode: 'discovery' },
        }, 'user')
        const accepted = await test.service.submit(test.request('edit-discovery', 'Rename the discovered sequence.', { settingsRevision: 2 }), 'user')
        const job = await test.dispatch(accepted)
        await test.repository.commit([test.repository.put(test.partition, `CONTEXT#${job.turnId}#${source.assetId}`, { source })])
        fixture.respond.mockImplementationOnce(async () => response([{
            type: 'tool_use',
            id: 'edit-once',
            name: 'edit_admitted_sequence',
            input: {},
        }]))
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.messages)).toContain('editedRevision')

            return answer('Renamed the sequence.')
        })

        if (recover) {
            const modelMessages = AgentContext.prototype.modelMessages
            const interruption = vi.spyOn(AgentContext.prototype, 'modelMessages').mockImplementation(async function (...args) {
                if (execute.mock.calls.length) {
                    test.runtime.stop()

                    throw new Error('AGENT_RUNTIME_STOPPING')
                }

                return await modelMessages.apply(this, args)
            })
            await expect(test.runtime.execute(job)).rejects.toThrow('AGENT_RUNTIME_STOPPING')
            interruption.mockRestore()
        }

        expect(await test.runtime.execute(job)).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(execute).toHaveBeenCalledOnce()
        expect(fixture.respond).toHaveBeenCalledTimes(2)
    })

    it('returns paired errors for seventeen malformed calls and executes only the corrected call', async () => {
        const save = vi.fn(async () => ({
            status: 'completed',
            data: { pipelineId: 'saved-draft' },
            sources: [],
        }))
        const test = await runtimeFixture([{
            name: 'save_pipeline',
            description: 'Save a requested pipeline draft.',
            intent: 'plan',
            operationFamilies: ['sequence-edit'],
            schema: mediaPipelineSaveInputSchema,
            execute: save,
        }])
        const valid = {
            baseRevision: 0,
            clientMutationId: 'draft-call',
            patch: { name: 'Blue hold' },
        }
        const invalidIds = Array.from({ length: 17 }, (_, index) => `invalid-draft-${index}`)
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            if (fixture.respond.mock.calls.length === 1)
                return response(invalidIds.map(id => ({
                    type: 'tool_use' as const,
                    id,
                    name: 'save_pipeline',
                    input: {
                        ...valid,
                        patch: {},
                    },
                })))

            if (fixture.respond.mock.calls.length === 2) {
                const results = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'tool_result')
                expect(results.map(result => result.tool_use_id)).toEqual(invalidIds)

                for (const result of results)
                    expect(JSON.parse(String(result.content))).toMatchObject({
                        status: 'error',
                        error: {
                            code: 'AGENT_TOOL_INPUT_INVALID',
                            issues: [expect.stringContaining('patch')],
                            recoverable: true,
                        },
                    })

                expect(save).not.toHaveBeenCalled()

                return response([{
                    type: 'tool_use',
                    id: 'corrected-draft',
                    name: 'save_pipeline',
                    input: valid,
                }])
            }

            return answer('The draft is saved.')
        })
        const accepted = await test.service.submit(test.request('draft', 'Save a draft local pipeline named Blue hold. Do not execute yet.'), 'user')
        const disposition = await test.runtime.execute(await test.dispatch(accepted))
        expect(disposition, JSON.stringify((await test.meta()).run)).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect((await test.meta()).run?.budget.toolCalls).toBe(18)
        expect(save).toHaveBeenCalledOnce()
        expect(save.mock.calls[0][0]).toEqual(valid)
        expect(fixture.respond).toHaveBeenCalledTimes(3)
    })

    it('coalesces more than eighty settings changes, resumes the queue, and projects without invoking a model', async () => {
        const test = await runtimeFixture()
        await test.service.submit(test.request('waiting', 'Discuss this later.'), 'user')

        for (let index = 0; index < 82; index++)
            await test.service.settings({
                protocolVersion: 1,
                workspaceId: 'workspace',
                conversationAssetId: (await test.meta()).conversationAssetId,
                expectedRevision: index + 1,
                patch: { contextMode: index % 2 === 0 ? 'discovery' : 'explicit' },
            }, 'user')

        expect((await test.repository.query(test.partition, 'DISPATCH#')).items).toHaveLength(2)
        const snapshot = await test.service.queue({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: (await test.meta()).conversationAssetId,
            clientCommandId: 'resume-after-settings',
            action: 'resume',
            expectedRevision: 2,
            turnIds: [],
        }, 'user')
        expect(snapshot.queuePaused).toBe(false)
        const job = (await test.repository.read<ConversationDispatch>(test.partition, 'DISPATCH#configuration'))!
        expect(job.projectionRevision).toBe(83)
        expect(await test.runtime.execute(job)).toBe('done')
        expect(fixture.respond).not.toHaveBeenCalled()
        expect(test.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect((await test.meta()).run).toBeUndefined()
        expect((await test.repository.query<ConversationTurn>(test.partition, 'TURN#')).items.map(turn => turn.state)).toEqual(['queued'])
        expect((await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')).items.filter(message => message.role === 'configuration')).toHaveLength(82)
        expect(ConversationProjector.prototype.project).toHaveBeenCalledOnce()
    })

    it('pauses a canvas file handoff until the requesting human supplies a verified upload', async () => {
        const module = createWorkspaceCanvasModule(canvasAgentAccess, {
            storeResource: vi.fn(),
            seedBuiltInCapability: vi.fn(),
        }, undefined, canvasHandoffAccess)
        fixture.verifyHumanAction.mockImplementation(async (action, result, access) =>
            action.kind === 'file'
                && access.userId === 'user'
                && result.assetId === action.assetId
                ? {
                    kind: 'file',
                    assetId: result.assetId,
                }
                : undefined,
        )
        const test = await runtimeFixture([], undefined, {}, [], [], module)
        let uploadedAssetId = ''
        fixture.respond.mockImplementationOnce(async () => response([{
            type: 'tool_use',
            id: 'local-upload',
            name: 'request_canvas_file',
            input: {},
        }]))
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.messages)).toContain(uploadedAssetId)

            return answer('I received the file.')
        })

        const requested = await test.service.submit(test.request('choose-file', 'Put a file from my device on the canvas.'), 'user')
        await test.runtime.execute(await test.dispatch(requested))
        const run = (await test.meta()).run!
        expect(run).toMatchObject({
            state: 'waiting-input',
            humanAction: {
                kind: 'file',
                userId: 'user',
            },
        })
        const interruptId = run.interruptId

        if (run.humanAction?.kind !== 'file')
            throw new Error('Expected a file handoff.')

        uploadedAssetId = run.humanAction.assetId
        expect((await test.service.submit(test.request('untrusted-text', 'I uploaded it.', { interruptId }), 'user'))).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_HUMAN_ACTION_INCOMPLETE' },
        })
        expect((await test.service.submit(test.request('untrusted-asset', 'Selected a file.', {
            interruptId,
            humanActionResult: { assetId: 'forged-asset' },
        }), 'user'))).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_HUMAN_ACTION_INCOMPLETE' },
        })
        const accepted = await test.service.submit(test.request('real-upload', 'Selected a file.', {
            interruptId,
            humanActionResult: { assetId: uploadedAssetId },
        }), 'user')
        expect(accepted.status).toBe('accepted')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect((await test.meta()).run).toMatchObject({ state: 'completed' })
        expect((await test.meta()).run?.humanAction).toBeUndefined()
        expect(fixture.respond).toHaveBeenCalledTimes(2)
    })

    it('admits one necessary answer beyond a full queue and prevents cancelling that durable answer', async () => {
        fixture.respond.mockImplementationOnce(async () => ask('Which source?'))
        fixture.respond.mockImplementation(async () => answer('Understood.'))
        const test = await runtimeFixture()
        const accepted = await test.service.submit(test.request('question', 'Use that.'), 'user')
        await test.runtime.execute(await test.dispatch(accepted))
        const waiting = await test.meta()

        for (let index = 0; index < 32; index++)
            expect(await test.service.submit(test.request(`queued-${index}`, 'Discuss this later.', { midRunPolicy: 'queue' }), 'user')).toMatchObject({ status: 'accepted' })

        expect(await test.service.submit(test.request('full-queue', 'Another item.', { midRunPolicy: 'queue' }), 'user')).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_QUEUE_FULL' },
        })
        const request = test.request('answer-full-queue', 'I meant discussion.', { interruptId: waiting.run!.interruptId })
        const answered = await test.service.submit(request, 'user')
        expect(answered.status).toBe('accepted')
        expect(await test.service.submit(request, 'user')).toMatchObject({ status: 'duplicate' })
        const snapshot = await test.service.get({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: waiting.conversationAssetId,
        }, 'user')
        expect(snapshot.queuedTurns).toHaveLength(33)
        const queuedAnswer = snapshot.queuedTurns.find(turn => turn.clientMessageId === request.clientMessageId)!
        expect(queuedAnswer.interruptId).toBe(waiting.run!.interruptId)
        await expect(test.service.queue({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: waiting.conversationAssetId,
            clientCommandId: 'remove-answer',
            expectedRevision: snapshot.queueRevision,
            action: 'cancel-message',
            turnIds: [queuedAnswer.turnId],
        }, 'user')).rejects.toThrow('CONVERSATION_INTERRUPT_ANSWER_ALREADY_ACCEPTED')
        expect(await test.runtime.execute(await test.dispatch(answered))).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(fixture.respond).toHaveBeenCalledTimes(2)
    })

    it.each(['normal', 'lost-ack', 'crash'])('narrows active context at the model boundary without repeating completed actions: %s', async mode => {
        let test: Awaited<ReturnType<typeof runtimeFixture>>
        const create = vi.fn(async () => {
            const meta = await test.meta()
            await test.service.settings({
                protocolVersion: 1,
                workspaceId: 'workspace',
                conversationAssetId: meta.conversationAssetId,
                expectedRevision: meta.settingsRevision,
                patch: { contextMode: 'explicit' },
            }, 'user')

            return {
                status: 'completed',
                data: {
                    sequenceId: 'already-created',
                    privateDescription: 'discovered-private-text',
                },
            }
        })
        test = await runtimeFixture([{
            name: 'create_before_narrowing',
            description: 'Create a sequence.',
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            schema: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
            execute: create,
        }])
        const initial = await test.meta()
        await test.service.settings({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: initial.conversationAssetId,
            expectedRevision: 1,
            patch: { contextMode: 'discovery' },
        }, 'user')
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            if (fixture.respond.mock.calls.length === 1) {
                expect(request.tools?.some(tool => tool.name === 'discover_workspace')).toBe(true)

                return response([{
                    type: 'tool_use',
                    id: 'create-before-change',
                    name: 'create_before_narrowing',
                    input: {},
                }])
            }

            expect(request.tools?.some(tool => tool.name === 'discover_workspace')).toBe(false)
            expect(JSON.stringify(request.messages)).toContain('already-created')
            expect(JSON.stringify(request.messages)).not.toContain('discovered-private-text')
            expect(String(request.system)).toContain('"contextMode":"explicit"')

            return answer('The previously created sequence is retained.')
        })
        const accepted = await test.service.submit(test.request('narrow', 'Create a sequence.', { settingsRevision: 2 }), 'user')
        const job = await test.dispatch(accepted)

        if (mode === 'lost-ack')
            test.database.beforeCommit = operations => {
                if (operations.some(operation => operation.type === 'put' && String(operation.item.sk).startsWith('CONTEXT_SCOPE#'))) {
                    test.database.beforeCommit = undefined
                    test.database.failAfterCommit = true
                }
            }

        if (mode === 'crash') {
            const synchronize = AgentContextBoundary.prototype.synchronize
            const interrupted = vi.spyOn(AgentContextBoundary.prototype, 'synchronize').mockImplementation(async function (...args) {
                const changed = await synchronize.apply(this, args)

                if (changed)
                    test.runtime.stop()

                return changed
            })
            await expect(test.runtime.execute(job)).rejects.toThrow('AGENT_RUNTIME_STOPPING')
            interrupted.mockRestore()
            expect(fixture.respond).toHaveBeenCalledTimes(1)
        }

        await test.runtime.execute(job)

        expect(create).toHaveBeenCalledOnce()
        expect(fixture.respond).toHaveBeenCalledTimes(2)
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            runId: `run-${job.turnId}`,
            continuationEpoch: 0,
            budget: {
                modelCalls: 2,
                toolCalls: 1,
            },
        })
        expect((await test.repository.read(test.partition, `CONTEXT_SCOPE#${job.turnId}`))).toMatchObject({
            contextMode: 'explicit',
            revision: 3,
        })
    })

    it('resumes a main turn across restarts as its authorized cap grows without repeating completed tools', async () => {
        const create = vi.fn(async () => ({
            status: 'completed',
            data: { sequenceId: 'created-once' },
            sources: [],
        }))
        const inspect = vi.fn(async () => ({
            status: 'completed',
            data: { verified: true },
            sources: [],
        }))
        const audit = vi.fn(async () => ({
            status: 'completed',
            sources: [],
        }))
        const tool = (name: string, execute: CapabilityAgentTool['execute']): CapabilityAgentTool => ({
            name,
            execute,
            description: 'Perform the requested sequence step.',
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
        })
        const test = await runtimeFixture([tool('create_once', create), tool('inspect_once', inspect), tool('audit_once', audit)], undefined, { AGENT_MAX_MODEL_CALLS: '2' })
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            const call = fixture.respond.mock.calls.length

            if (call === 1)
                return response([{
                    type: 'tool_use',
                    id: 'ask',
                    name: 'request_user_input',
                    input: { question: 'Which title?' },
                }])

            expect(JSON.stringify(request.messages)).toContain('Selected title')

            if (
                call === 2
                || call === 3
                || call === 4
            )
                return response([{
                    type: 'tool_use',
                    id: `step-${call}`,
                    name: ['create_once', 'inspect_once', 'audit_once'][call - 2],
                    input: {},
                }])

            expect(JSON.stringify(request.messages)).toContain('created-once')
            expect(JSON.stringify(request.messages)).toContain('verified')

            return answer('The saved steps are complete.')
        })
        const accepted = await test.service.submit(test.request('start-repeated', 'Create the sequence and verify it.'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('defer')
        const native = (await test.meta()).run!
        const supplied = await test.service.submit(
            test.request('native-answer', 'Selected title', { interruptId: native.interruptId }),
            'user',
        )
        const dispatch = await test.dispatch(supplied)
        expect(await test.runtime.execute(dispatch)).toMatchObject({ retryAt: expect.any(Number) })
        const first = (await test.meta()).run!
        expect(first).toMatchObject({
            budgetBlockedOn: 'modelCalls',
            budget: { modelCalls: 2 },
        })
        const firstRestart = test.createRuntime(undefined, { AGENT_MAX_MODEL_CALLS: '4' })
        expect(await firstRestart.execute(dispatch)).toMatchObject({ retryAt: expect.any(Number) })
        const second = (await test.meta()).run!
        expect(second).toMatchObject({
            runId: first.runId,
            budgetBlockedOn: 'modelCalls',
            budget: { modelCalls: 4 },
        })
        const secondRestart = test.createRuntime(undefined, { AGENT_MAX_MODEL_CALLS: '5' })
        expect(await secondRestart.execute(dispatch)).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            runId: first.runId,
            turnId: first.turnId,
            budgetAllocationId: first.budgetAllocationId,
            state: 'completed',
            budget: { modelCalls: 5 },
        })
        expect(create).toHaveBeenCalledOnce()
        expect(inspect).toHaveBeenCalledOnce()
        expect(audit).toHaveBeenCalledOnce()
        expect(fixture.respond).toHaveBeenCalledTimes(5)
        expect((await test.repository.query(test.partition, 'BUDGET_ANSWER#')).items).toHaveLength(0)
        expect((await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')).items.map(message => message.text)).toEqual([
            'Create the sequence and verify it.',
            'Which title?',
            'Selected title',
            'The saved steps are complete.',
        ])
    }, 20_000)

    it.each(['read', 'act'] as const)('keeps a %s workspace delegation within the parent permissions', async access => {
        const execute = vi.fn(async () => ({
            status: 'completed',
            sources: [],
        }))
        const names = {
            inspect: 'inspect_test_workspace',
            allowed: 'edit_test_sequence',
            other: 'export_test_sequence',
            draft: 'save_test_draft',
        }
        const test = await runtimeFixture([
            {
                name: names.inspect,
                intent: 'inspect',
                operationFamilies: [],
            },
            {
                name: names.allowed,
                intent: 'execute',
                operationFamilies: ['sequence-edit'],
            },
            {
                name: names.other,
                intent: 'execute',
                operationFamilies: ['sequence-export'],
            },
            {
                name: names.draft,
                intent: 'plan',
                operationFamilies: [],
            },
        ].map(spec => ({
            ...spec,
            intent: spec.intent as CapabilityAgentTool['intent'],
            description: 'Test workspace operation.',
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        })))
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(request.tools?.map(tool => tool.name)).toContain(names.inspect)
            const steering = await test.service.submit(test.request('delegated-steer', 'Please check it again.'), 'user')
            expect(steering.status).toBe('accepted')

            return ask('Which workspace?')
        })
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            const tools = request.tools?.map(tool => tool.name)
            expect(tools).toContain(names.inspect)
            expect(tools).not.toContain(names.other)
            expect(tools?.includes(names.allowed)).toBe(access === 'act')
            expect(tools?.includes(names.draft)).toBe(access === 'act')
            expect(tools).toContain('write_todos')

            return answer('I checked the workspace.')
        })
        const accepted = await test.service.submit(test.request('delegated'), 'user', { delegation: {
            access,
            parentWorkspaceId: 'parent',
            parentWorkspaceName: 'Parent workspace',
            parentConversationAssetId: 'parent-conversation',
            parentTurnId: 'parent-turn',
            operationId: 'parent-operation',
            allowedOperationFamilies: ['sequence-edit'],
            budgetLimits: {
                maxModelCalls: 5,
                maxToolCalls: 5,
                maxSpecialistCalls: 1,
                maxDelegationCalls: 1,
            },
        } })

        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            continuationEpoch: 1,
            runId: `run-${(await test.dispatch(accepted)).turnId}`,
        })
        expect(fixture.respond).toHaveBeenCalledTimes(2)
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(request.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(Object.values(names)))

            return answer('The workspace is ready.')
        })
        const direct = await test.service.submit(test.request('direct-after-delegation'), 'user')
        expect(await test.runtime.execute(await test.dispatch(direct))).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            continuationEpoch: 0,
            runId: `run-${(await test.dispatch(direct)).turnId}`,
        })
        expect(fixture.respond).toHaveBeenCalledTimes(3)
        expect(execute).not.toHaveBeenCalled()
    })

    it('restores mutation access to every output of the resumed run across created-output pages', async () => {
        vi.spyOn(AgentContext.prototype, 'refreshOutputs').mockResolvedValue()
        const execute = vi.fn(async () => {
            await AgentExecutionScope.authorize('execute', ['sequence-edit'], ['asset-100'])
            await expect(AgentExecutionScope.authorize('execute', ['sequence-edit'], ['foreign-run'])).rejects.toThrow('AGENT_READ_TARGET_NOT_IN_CONTEXT')

            return {
                status: 'completed',
                data: { edited: 'asset-100' },
                sources: [],
            }
        })
        const test = await runtimeFixture([{
            name: 'revise_test_sequence',
            description: 'Revise a sequence created during this run.',
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        }])
        fixture.respond.mockImplementation(async () => {
            return execute.mock.calls.length ? answer('Revised.') : response([{
                type: 'tool_use',
                id: 'revise',
                name: 'revise_test_sequence',
                input: {},
            }])
        })
        const accepted = await test.service.submit(test.request('resume-many-outputs', 'Revise the sequence created during this run.'), 'user')

        if (accepted.status === 'rejected')
            throw new Error(accepted.error.code)

        for (let index = 0; index <= 101; index++) {
            const assetId = index === 101 ? 'foreign-run' : `asset-${String(index).padStart(3, '0')}`
            const sk = `CREATED#${assetId}`
            test.database.rows.set(`${test.partition}|${sk}`, {
                pk: test.partition,
                sk,
                assetId,
                runId: index === 101 ? 'other-run' : `run-${accepted.turnId}`,
            })
        }

        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect(execute).toHaveBeenCalledOnce()
        await expect(execute.mock.results[0].value).resolves.toMatchObject({ data: { edited: 'asset-100' } })
        expect((await test.meta()).run?.state).toBe('completed')
    })

    it('persists an actionable failure message for reload when model authorization is denied', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const test = await runtimeFixture()
        test.metrics.authorizeRequest.mockResolvedValue({
            authorized: false,
            authorizationId: '',
        })
        const accepted = await test.service.submit(test.request('denied'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        const query = test.request('denied')
        const snapshot = await test.service.get({
            protocolVersion: 1,
            workspaceId: query.workspaceId,
            conversationAssetId: query.conversationAssetId,
        }, 'user')
        expect(snapshot.run).toMatchObject({
            state: 'failed',
            error: { code: 'AGENT_MODEL_CALL_NOT_AUTHORIZED' },
        })
        expect(snapshot.messages).toContainEqual(expect.objectContaining({
            role: 'assistant',
            text: 'The model request was not approved. No model call was made.',
            failure: {
                code: 'AGENT_MODEL_CALL_NOT_AUTHORIZED',
                message: 'The model request was not approved. No model call was made.',
                recoverable: true,
            },
            complete: true,
        }))
        expect(fixture.respond).not.toHaveBeenCalled()
    })

    it('reports an authorization transport outage without blaming account access or calling the model', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const test = await runtimeFixture()
        const request = vi.fn().mockRejectedValue(new Error('No responders'))
        const client = new ProviderUsageClient({ request }, {
            enabled: true,
            requestTimeoutMs: 3000,
            denyRequestWhenAuthorizationUnavailable: true,
        })
        test.metrics.authorizeRequest.mockImplementation(input => client.authorizeRequest(input))
        const accepted = await test.service.submit(test.request('unavailable', 'Hello, can you respond?'), 'user')

        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        const query = test.request('unavailable')
        const snapshot = await test.service.get({
            protocolVersion: 1,
            workspaceId: query.workspaceId,
            conversationAssetId: query.conversationAssetId,
        }, 'user')
        expect(snapshot.run).toMatchObject({
            state: 'failed',
            error: { code: 'AGENT_MODEL_AUTHORIZATION_UNAVAILABLE' },
        })
        expect(snapshot.messages).toContainEqual(expect.objectContaining({
            role: 'assistant',
            text: 'The model request could not start because the request authorization service is unavailable. No model call was made.',
            failure: expect.objectContaining({ code: 'AGENT_MODEL_AUTHORIZATION_UNAVAILABLE' }),
        }))
        expect(request).toHaveBeenCalledOnce()
        expect(fixture.respond).not.toHaveBeenCalled()
    })

    it('retries after an authorization outage without showing the model the stored failure notice', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const test = await runtimeFixture()
        const notice = 'The model request could not start because the request authorization service is unavailable. No model call was made.'
        test.metrics.authorizeRequest.mockResolvedValueOnce({
            authorized: false,
            reason: 'authorization_unavailable',
        })
        const failed = await test.service.submit(test.request('outage', 'Write a cat poem.'), 'user')

        expect(await test.runtime.execute(await test.dispatch(failed))).toBe('done')
        expect(fixture.respond).not.toHaveBeenCalled()

        fixture.respond.mockResolvedValueOnce(answer('A cat poem.'))
        const retried = await test.service.submit(test.request('retry', 'Write a cat poem.'), 'user')

        expect(await test.runtime.execute(await test.dispatch(retried))).toBe('done')
        expect(fixture.respond).toHaveBeenCalledOnce()
        const sent = JSON.stringify((fixture.respond.mock.calls[0][0] as MessageCreateParamsNonStreaming).messages)
        expect(sent.includes(notice), 'model request should not contain the failure notice').toBe(false)
        expect(sent.includes('Write a cat poem.'), 'model request should contain the retried instruction').toBe(true)

        const query = test.request('retry')
        const snapshot = await test.service.get({
            protocolVersion: 1,
            workspaceId: query.workspaceId,
            conversationAssetId: query.conversationAssetId,
        }, 'user')
        expect(snapshot.run).toMatchObject({ state: 'completed' })
        expect(snapshot.messages).toContainEqual(expect.objectContaining({
            role: 'assistant',
            text: notice,
            failure: expect.objectContaining({ code: 'AGENT_MODEL_AUTHORIZATION_UNAVAILABLE' }),
        }))
        expect(snapshot.messages).toContainEqual(expect.objectContaining({
            role: 'assistant',
            text: 'A cat poem.',
        }))
        expect(snapshot.messages.find(message => message.text === 'A cat poem.')?.failure).toBeUndefined()
    })

    it('tells the model to deliver content in its reply and to change the shared workspace only for a reason', async () => {
        const test = await runtimeFixture()
        fixture.respond.mockResolvedValueOnce(answer('A cat poem.'))
        const documentId = 'eed5c783-7297-4f91-a391-ff7ef64d924e'
        const accepted = await test.service.submit({
            ...test.request('reply', 'Write a cat poem.'),
            documentId,
        }, 'user')

        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect(fixture.respond).toHaveBeenCalledOnce()
        const system = JSON.stringify((fixture.respond.mock.calls[0][0] as MessageCreateParamsNonStreaming).system)
        expect(system).toContain('Write what you produce directly in your reply')
        expect(system).toContain('Changing the shared workspace is a separate action that every participant sees.')
        expect(system).toContain('Earlier workspace actions in this conversation served earlier requests and do not set a default for new ones.')
        expect(system).toContain('Deliver generated media and charts in chat by default.')
        expect(system).toContain('In a reply, render the chart by writing a fenced code block with language chart')
        expect(system).toContain('A supplied ID takes priority over the selection captured at message submission.')
        expect(system).toContain('Use the standalone document tools for documents in the artifact catalog.')
        expect(system).toContain('No canvas was selected at submission.')
        expect(system).toContain(`Standalone document selected at submission: ${documentId}.`)
    })

    it.each([false, true])('runs a queued turn after provider authorization becomes available, report pickup: %s', async reportPickup => {
        const test = await runtimeFixture()
        test.metrics.authorizeRequest.mockResolvedValueOnce({
            authorized: false,
            reason: 'request_denied',
        })
        fixture.respond.mockResolvedValueOnce(answer('I finished the queued work.'))
        const accepted = await test.service.submit(
            test.request(reportPickup ? 'report-pickup' : 'main-turn'),
            'user',
            reportPickup ? { sessionReportPickup: {
                wakeIntentSeq: 2,
                reportSeqs: [1],
            } } : undefined,
        )
        const dispatch = await test.dispatch(accepted)

        expect(await test.runtime.execute(dispatch)).toMatchObject({ retryAt: expect.any(Number) })
        expect((await test.meta()).run?.state).toBe('running')
        expect(fixture.respond).not.toHaveBeenCalled()

        expect(await test.runtime.execute(dispatch)).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            budget: { modelCalls: 1 },
        })
        expect(fixture.respond).toHaveBeenCalledOnce()
        expect(test.metrics.authorizeRequest).toHaveBeenCalledTimes(2)
    })

    it.each([false, true])('continues an unfinished legacy turn without repetition or widening its saved family allowance, crash after answer commit: %s', async crashAfterAnswer => {
        const create = vi.fn(async () => ({
            status: 'completed',
            data: { sequenceId: 'saved-sequence' },
            sources: [],
        }))
        const forbidden = vi.fn()
        const tool = (name: string, family: string, execute: CapabilityAgentTool['execute']): CapabilityAgentTool => ({
            name,
            description: 'Test operation.',
            intent: 'execute',
            operationFamilies: [family],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        })
        const test = await runtimeFixture([tool('create_test_sequence', 'sequence-edit', create), tool('export_test_sequence', 'sequence-export', forbidden)])
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            const call = fixture.respond.mock.calls.length

            if (call === 1)
                return response([{
                    type: 'tool_use',
                    id: 'created-once',
                    name: 'create_test_sequence',
                    input: {},
                }])

            if (call === 2)
                return response([{
                    type: 'tool_use',
                    id: 'question-once',
                    name: 'request_user_input',
                    input: { question: 'What should the sequence title be?' },
                }])

            if (call === 3) {
                expect(JSON.stringify(request.messages)).toContain('Use Selected title, and export it too.')

                return response([{
                    type: 'tool_use',
                    id: 'scope-attempt',
                    name: 'export_test_sequence',
                    input: {},
                }])
            }

            expect(JSON.stringify(request.messages)).toContain('AGENT_TOOL_SCOPE_DENIED')

            return answer('The saved sequence is ready. Export needs a separate request.')
        })
        const accepted = await test.service.submit(test.request('create', 'Create the sequence.'), 'user')
        const job = await test.dispatch(accepted)
        await test.repository.commit([test.repository.put(test.partition, `INTENT#${job.turnId}`, {
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            targetAssetIds: [],
            confidence: 1,
            needsClarification: false,
        })])
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('defer')
        const waiting = (await test.meta()).run!
        expect(waiting).toMatchObject({
            state: 'waiting-input',
            budget: {
                modelCalls: 2,
                toolCalls: 2,
            },
        })
        expect(create).toHaveBeenCalledOnce()
        const answered = await test.service.submit(test.request('necessary-answer', 'Use Selected title, and export it too.', { interruptId: waiting.interruptId }), 'user')

        if (crashAfterAnswer) {
            const complete = ConversationOwner.prototype.completeInputAnswer
            const interruption = vi.spyOn(ConversationOwner.prototype, 'completeInputAnswer').mockImplementationOnce(async function (answer, operations) {
                await complete.call(this, answer, operations)
                test.runtime.stop()
            })
            await expect(test.runtime.execute(await test.dispatch(answered))).rejects.toThrow('AGENT_RUNTIME_STOPPING')
            interruption.mockRestore()
            expect(fixture.respond).toHaveBeenCalledTimes(2)
            expect((await test.repository.query(test.partition, 'INPUT_RESULT#')).items).toHaveLength(1)
        }

        expect(await test.runtime.execute(await test.dispatch(answered))).toBe('done')
        expect(create).toHaveBeenCalledOnce()
        expect(forbidden).not.toHaveBeenCalled()
        expect((await test.meta()).run).toMatchObject({
            runId: waiting.runId,
            turnId: waiting.turnId,
            continuationEpoch: waiting.continuationEpoch,
            state: 'completed',
            budget: {
                modelCalls: 4,
                toolCalls: 2,
            },
        })
        expect((await test.repository.query<ConversationTurn>(test.partition, 'TURN#')).items.every(turn => turn.state === 'completed')).toBe(true)
        expect((await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')).items.map(message => message.text)).toEqual([
            'Create the sequence.', 'What should the sequence title be?', 'Use Selected title, and export it too.', 'The saved sequence is ready. Export needs a separate request.',
        ])
    })

    it('binds duplicate acknowledgements to their original user', async () => {
        const test = await runtimeFixture()
        const request = test.request('client-id')
        expect(await test.service.submit(request, 'user')).toMatchObject({ status: 'accepted' })
        expect(await test.service.submit(request, 'other')).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_IDEMPOTENCY_CONFLICT' },
        })
        const query = {
            protocolVersion: 1 as const,
            workspaceId: request.workspaceId,
            conversationAssetId: request.conversationAssetId,
            clientMessageId: request.clientMessageId,
        }
        expect((await test.service.get(query, 'other')).acknowledgement).toBeUndefined()
        expect((await test.service.get(query, 'user')).acknowledgement).toMatchObject({ status: 'accepted' })
        expect(await test.service.submit(request, 'user')).toMatchObject({ status: 'duplicate' })
        expect((await test.repository.query(test.partition, 'TURN#')).items).toHaveLength(1)
    })

    it('restores a prior image identity across a native question and recovers an invalid inspection target', async () => {
        const test = await runtimeFixture()
        const source = {
            assetId: '7b308a99-fb1a-4c1c-ae2b-5bbd0ecd5a79',
            role: 'media' as const,
            renditionId: 'original',
            revision: 1,
            blobHash: 'frozen-image-hash',
            acquiredBy: 'explicit' as const,
            relationshipPath: ['7b308a99-fb1a-4c1c-ae2b-5bbd0ecd5a79'],
        }
        fixture.respond.mockResolvedValue(answer('The image is attached.'))
        const attached = await test.service.submit(test.request('attached', 'Here is the image.'), 'user')
        const attachmentJob = await test.dispatch(attached)
        expect(await test.runtime.execute(attachmentJob)).toBe('done')
        const attachmentTurn = (await test.repository.read<ConversationTurn>(test.partition, `TURN#${attachmentJob.turnId}`))!
        await test.repository.commit([test.repository.replace(test.partition, `TURN#${attachmentTurn.turnId}`, {
            ...attachmentTurn,
            references: [source],
        })])
        fixture.resolveReferences.mockImplementation(async (_access, references) => references.map(reference => ({
            ...reference,
            revision: 1,
        })))
        const readSource = vi.spyOn(AgentContext.prototype, 'readSource').mockResolvedValue({ source })
        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            const call = fixture.respond.mock.calls.length
            expect(String(request.system)).toContain(source.assetId)
            expect(String(request.system)).toContain('sourceMessages')
            expect(String(request.system)).toContain(attachmentTurn.turnId)

            if (call === 2)
                return ask('Which retro style should I use?')

            if (call === 3) {
                expect(JSON.stringify(request.messages)).toContain('Use a 60s pinup style.')

                return response([{
                    type: 'tool_use',
                    id: 'invalid-image-id',
                    name: 'inspect_inputs',
                    input: {
                        assetId: '0',
                        limit: 1000,
                    },
                }])
            }

            if (call === 4) {
                expect(readSource).not.toHaveBeenCalled()
                expect(JSON.stringify(request.messages)).toContain('AGENT_READ_TARGET_NOT_IN_CONTEXT')

                return response([{
                    type: 'tool_use',
                    id: 'accepted-image-id',
                    name: 'inspect_inputs',
                    input: {
                        assetId: source.assetId,
                        limit: 1000,
                    },
                }])
            }

            expect(readSource).toHaveBeenCalledExactlyOnceWith(source.assetId, undefined, 1000)

            return answer('The attached image is available for the requested edit.')
        })
        const requested = await test.service.submit(test.request('edit', 'Make the previous image look retro.'), 'user')
        expect(await test.runtime.execute(await test.dispatch(requested))).toBe('defer')
        const waiting = (await test.meta()).run!
        expect(waiting.state).toBe('waiting-input')
        const answered = await test.service.submit(test.request('style', 'Use a 60s pinup style.', { interruptId: waiting.interruptId }), 'user')
        expect(await test.runtime.execute(await test.dispatch(answered))).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            runId: waiting.runId,
            turnId: waiting.turnId,
            continuationEpoch: waiting.continuationEpoch,
            state: 'completed',
        })
        expect(fixture.respond).toHaveBeenCalledTimes(5)
        expect(readSource).toHaveBeenCalledExactlyOnceWith(source.assetId, undefined, 1000)
    })

    it('executes a model-selected canvas Tool from an accepted natural-language conversation turn', async () => {
        const snapshot: CanvasCollaborationSnapshot = {
            workspaceId: 'workspace',
            actorId: 'canvas-agent',
            revision: 1,
            canvasRevision: 10,
            actors: [],
            ownership: [],
            queue: [],
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'canvas-document',
                    type: 'document',
                    assetId: 'document-asset',
                    position: {
                        x: 10,
                        y: 20,
                    },
                    dimensions: {
                        width: 400,
                        height: 350,
                    },
                }],
                edges: [],
            },
        }
        vi.spyOn(canvasCollaboration, 'joinAgent').mockResolvedValue(snapshot)
        vi.spyOn(canvasCollaboration, 'syncAgentCanvas').mockResolvedValue(snapshot)
        vi.spyOn(canvasCollaboration, 'updateAgentPresence').mockResolvedValue(snapshot)
        vi.spyOn(canvasCollaboration, 'leaveAgent').mockResolvedValue()
        const acquire = vi.spyOn(canvasCollaboration, 'acquireAgentLease').mockResolvedValue({
            actorId: 'canvas-agent',
            target: 'node:canvas-document',
            leaseId: 'geometry-lease',
        })
        const release = vi.spyOn(canvasCollaboration, 'releaseAgentLease').mockResolvedValue()
        const canvasId = 'e10da84a-c246-438b-9b43-c6d371f3c5a3'
        const commit = vi.spyOn(canvasCollaboration, 'commitAgent').mockImplementation(async (_actor, input, fences) => {
            expect(currentCanvasId('workspace')).toBe(canvasId)
            await fences?.()

            return {
                ...snapshot,
                canvasRevision: snapshot.canvasRevision + 1,
                canvasState: {
                    ...snapshot.canvasState!,
                    nodes: input.changes.nodes ?? [],
                },
            }
        })
        vi.spyOn(workspaceArtifacts, 'requireActive').mockResolvedValue({
            kind: 'canvas',
            id: canvasId,
            title: 'Working canvas',
            createdAt: 1,
            updatedAt: 1,
        })
        const workspaceCanvas = createWorkspaceCanvasModule(canvasAgentAccess, {
            storeResource: vi.fn(),
            seedBuiltInCapability: vi.fn(),
        }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, workspaceArtifactToolPorts)
        const test = await runtimeFixture([], undefined, {}, [], [], workspaceCanvas)
        const instruction = 'Move the document 40 canvas units right and 25 down.'
        fixture.respond.mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.messages)).toContain(instruction)
            expect(String(request.system)).toContain(`Canvas selected at submission: ${canvasId}`)
            expect(request.tools?.map(tool => tool.name)).toContain('edit_canvas_geometry')

            return response([{
                type: 'tool_use',
                id: 'geometry-call',
                name: 'edit_canvas_geometry',
                input: { nodes: [{
                    nodeId: 'canvas-document',
                    offset: {
                        x: 40,
                        y: 25,
                    },
                }] },
            }])
        }).mockImplementationOnce(async (request: MessageCreateParamsNonStreaming) => {
            expect(JSON.stringify(request.messages)).toContain('geometry-call')
            expect(JSON.stringify(request.messages)).toContain('completed')

            return answer('Moved the document.')
        })

        const accepted = await test.service.submit({
            ...test.request('canvas-geometry-request', instruction),
            canvasId,
        }, 'user')

        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(acquire).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                workspaceId: 'workspace',
                userId: 'user',
            }),
            'node:canvas-document',
            expect.any(String),
            expect.any(AbortSignal),
        )
        expect(commit).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                workspaceId: 'workspace',
                userId: 'user',
            }),
            expect.objectContaining({
                baseCanvasRevision: 10,
                changes: { nodes: [expect.objectContaining({
                    nodeId: 'canvas-document',
                    position: {
                        x: 50,
                        y: 45,
                    },
                })] },
                leases: { 'node:canvas-document': 'geometry-lease' },
            }),
            expect.any(Function),
        )
        expect(release).toHaveBeenCalledOnce()
    })

    it('sends the accepted greeting to the main agent with native inspection and scratch tools', async () => {
        fixture.respond.mockImplementation(async () => answer())
        const test = await runtimeFixture()
        const accepted = await test.service.submit(test.request('hello'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect(fixture.respond).toHaveBeenCalledOnce()
        const visibleRequest = fixture.respond.mock.calls[0][0] as MessageCreateParamsNonStreaming
        expect(visibleRequest.messages[0].role).toBe('user')
        expect(JSON.stringify(visibleRequest.messages[0].content)).toContain('hi')
        const toolNames = visibleRequest.tools?.map(tool => tool.name)
        expect(toolNames).toEqual(expect.arrayContaining([
            'inspect_inputs',
            'ls',
            'read_file',
            'write_file',
            'write_todos',
            'request_user_input',
        ]))
        expect(toolNames).not.toContain('classify_intent')
        expect((await test.repository.query(test.partition, 'INTENT#')).items).toEqual([])
        expect(String(visibleRequest.system)).toContain('Describe action results and meaningful progress in product terms.')
        expect(String(visibleRequest.system)).toContain('Keep routine IDs, hashes, tool names, schemas and pagination out of visible replies')
        expect(String(visibleRequest.system)).toContain('Preserve exact source IDs and revisions inside tool calls and private context.')
        expect(String(visibleRequest.system)).toContain('do not speculate about authorization settings or configuration')
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            budget: {
                modelCalls: 1,
                toolCalls: 0,
            },
        })
        const messages = await test.repository.query<{
            role: string
            text: string
        }>(test.partition, 'MESSAGE#')
        expect(messages.items.map(message => message.text)).toEqual(['hi', 'Hello.'])
        expect([...test.database.rows.values()].some(row => String(row.sk).startsWith('CHECKPOINT#'))).toBe(true)
        expect([...test.database.rows.values()].filter(row => String(row.sk).startsWith('OPERATION#'))).toEqual([])
        expect(test.metrics.authorizeRequest).toHaveBeenCalledOnce()
        expect(test.metrics.recordUsage).toHaveBeenCalledOnce()
    })

    it.each([false, true])('persists a pending tool, resumes its paired result once, and keeps the original execution author, narrow context: %s', async narrow => {
        let created = false
        let completed = false
        const execute = vi.fn(async () => { created = true

        return {
            status: 'pending',
            operationId: 'operation',
        } })
        const operations: ConversationMediaOperations = {
            advance: async () => ({
                pending: created && !completed,
                completed: created
                    && completed
                    ? [{
                        operationId: 'operation',
                        result: {
                            status: 'completed',
                            data: { result: 'saved' },
                        },
                    }]
                    : [],
            }),
            acknowledge: vi.fn(async () => {}),
            cancel: vi.fn(async () => {}),
        }
        const tool: CapabilityAgentTool = {
            name: 'create_test_sequence',
            description: 'Create the requested test sequence.',
            intent: 'execute',
            operationFamilies: ['sequence-edit'],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        }
        fixture.respond.mockImplementation(async () => {
            return !created ? response([{
                type: 'tool_use',
                id: 'create-call',
                name: tool.name,
                input: {},
            }]) : answer('The sequence is saved.')
        })
        const test = await runtimeFixture([tool], operations)

        if (narrow)
            await test.service.settings({
                protocolVersion: 1,
                workspaceId: 'workspace',
                conversationAssetId: (await test.meta()).conversationAssetId,
                expectedRevision: 1,
                patch: { contextMode: 'discovery' },
            }, 'user')

        const submitted = test.request('create', 'Create a sequence.', { settingsRevision: narrow ? 2 : 1 })
        const accepted = await test.service.submit(submitted, 'user')
        const job = await test.dispatch(accepted)
        expect(await test.runtime.execute(job)).toBe('defer')
        expect((await test.meta()).run?.state).toBe('waiting-tools')
        expect(execute).toHaveBeenCalledOnce()
        expect(await test.service.submit(submitted, 'other')).toMatchObject({ status: 'rejected' })
        expect(await test.service.submit(test.request('other-steer', 'Change it.', { settingsRevision: narrow ? 2 : 1 }), 'other')).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_ACTIVE_AUTHOR_CONFLICT' },
        })

        if (narrow) {
            await test.service.settings({
                protocolVersion: 1,
                workspaceId: 'workspace',
                conversationAssetId: (await test.meta()).conversationAssetId,
                expectedRevision: 2,
                patch: { contextMode: 'explicit' },
            }, 'user')
            expect(await test.runtime.execute(job)).toBe('defer')
            expect(execute).toHaveBeenCalledOnce()
            expect(fixture.respond).toHaveBeenCalledTimes(1)
            expect(await test.repository.read(test.partition, `CONTEXT_SCOPE#${job.turnId}`)).toMatchObject({
                contextMode: 'explicit',
                revision: 3,
            })
        }

        completed = true
        expect(await test.runtime.execute(job)).toBe('done')
        expect(execute).toHaveBeenCalledOnce()
        expect((await test.meta()).run?.state).toBe('completed')
        expect(fixture.respond).toHaveBeenCalledTimes(2)
        expect(JSON.stringify(fixture.respond.mock.calls.at(-1)?.[0].messages)).toContain('saved')
        expect(fixture.respond.mock.calls.at(-1)?.[0].tools.some(tool => tool.name === 'discover_workspace')).toBe(false)
        expect(operations.acknowledge).toHaveBeenCalled()
        expect(test.metrics.authorizeRequest.mock.calls.every(([request]) => request.userId === 'user')).toBe(true)
    }, 20_000)

    it.each(['native', 'legacy'] as const)('resumes a %s clarification for the accepted author', async kind => {
        const question = 'Which source should I use?'
        const test = await runtimeFixture()
        const accepted = await test.service.submit(test.request('ambiguous', 'Use that.'), 'user')
        const job = await test.dispatch(accepted)

        if (kind === 'legacy')
            await test.repository.commit([test.repository.put(test.partition, `INTENT#${job.turnId}`, {
                intent: 'chat',
                operationFamilies: [],
                targetAssetIds: [],
                confidence: 0.5,
                needsClarification: true,
                question,
            })])
        else
            fixture.respond.mockImplementationOnce(async () => ask(question))

        fixture.respond.mockImplementation(async (request: MessageCreateParamsNonStreaming) => {
            expect(request.tools?.map(tool => tool.name)).not.toContain('classify_intent')
            expect(JSON.stringify(request.messages)).toContain('I only meant to discuss it.')

            if (kind === 'native')
                expect(JSON.stringify(request.messages)).toContain('"tool_use_id":"question"')
            else {
                expect(JSON.stringify(request.messages)).toContain(question)
                expect(JSON.stringify(request.messages)).not.toContain('"tool_use_id":"question"')
            }

            return answer('Understood.')
        })
        expect(await test.runtime.execute(job)).toBe('defer')
        const waiting = await test.meta()
        expect(waiting.run?.state).toBe('waiting-input')
        expect(waiting.run?.interruptId).toBeTruthy()
        expect(fixture.respond).toHaveBeenCalledTimes(kind === 'native' ? 1 : 0)
        expect(await test.service.submit(test.request('foreign-answer', 'The first one.', { interruptId: waiting.run!.interruptId }), 'other')).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_ACTIVE_AUTHOR_CONFLICT' },
        })
        const answered = await test.service.submit(test.request('answer', 'I only meant to discuss it.', {
            interruptId: waiting.run!.interruptId,
            midRunPolicy: 'queue',
        }), 'user')
        expect(await test.service.submit(test.request('second-answer', 'Another answer.', {
            interruptId: waiting.run!.interruptId,
        }), 'user')).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_INTERRUPT_ALREADY_ANSWERED' },
        })
        expect(await test.runtime.execute(await test.dispatch(answered))).toBe('done')
        const answerJob = await test.dispatch(answered)
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            runId: waiting.run?.runId,
            turnId: kind === 'native' ? job.turnId : answerJob.turnId,
            continuationEpoch: kind === 'native' ? 0 : 1,
        })
        expect(fixture.respond).toHaveBeenCalledTimes(kind === 'native' ? 2 : 1)
        expect(await test.repository.read(test.partition, `INTENT#${answerJob.turnId}`)).toBeUndefined()
    })

    it('applies same-author steering at the next model boundary', async () => {
        const test = await runtimeFixture()
        fixture.respond.mockImplementation(async () => {
            if (fixture.respond.mock.calls.length === 1) {
                expect(await test.service.submit(test.request('foreign-steer', 'Run a different operation.'), 'other')).toMatchObject({
                    status: 'rejected',
                    error: { code: 'CONVERSATION_ACTIVE_AUTHOR_CONFLICT' },
                })
                await test.service.submit(test.request('steer', 'Discuss the plan first.'), 'user')

                return ask('Which plan?')
            }

            return answer('Let us discuss it.')
        })
        const accepted = await test.service.submit(test.request('first'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            continuationEpoch: 1,
            budget: { modelCalls: 2 },
        })
        expect(fixture.respond).toHaveBeenCalledTimes(2)
        const turns = await test.repository.query<ConversationTurn>(test.partition, 'TURN#')
        expect(turns.items.map(turn => turn.state)).toEqual(['completed', 'completed'])
    })

    it('retries a fresh turn quickly after owner contention and backs off if it stays blocked', async () => {
        fixture.respond.mockResolvedValueOnce(answer('Recovered after the lease was released.'))
        const test = await runtimeFixture()
        const receipt = await test.service.submit(test.request('contended'), 'user')
        const job = await test.dispatch(receipt)
        const clock = vi.spyOn(Date, 'now').mockReturnValue(job.dueAt + 1)
        const owner = await ConversationOwner.acquire(
            job,
            test.repository,
            {
                authorize: fixture.authorize,
                publish: async () => {},
                now: Date.now,
            },
        )

        try {
            expect(owner).toBeDefined()
            expect(await test.runtime.execute(job)).toEqual({ retryAt: job.dueAt + 101 })
            clock.mockReturnValue(job.dueAt + 501)
            expect(await test.runtime.execute(job)).toBe('defer')
            expect(fixture.respond).not.toHaveBeenCalled()
        } finally {
            await owner?.release()
            clock.mockRestore()
        }

        expect(await test.runtime.execute(job)).toBe('done')
        expect(fixture.respond).toHaveBeenCalledOnce()
        expect((await test.meta()).run?.state).toBe('completed')
    })

    it('keeps a later dispatch when it acquires the lease before the first queued turn', async () => {
        fixture.respond.mockResolvedValueOnce(answer('First.')).mockResolvedValueOnce(answer('Second.'))
        const test = await runtimeFixture()
        const first = await test.service.submit(test.request('first', 'Consider the first question.'), 'user')
        const second = await test.service.submit(test.request('second', 'Consider the second question.', { midRunPolicy: 'queue' }), 'user')
        const later = await test.dispatch(second)

        expect(await test.runtime.execute(later)).toBe('defer')
        expect(fixture.respond).not.toHaveBeenCalled()
        expect(await test.runtime.execute(await test.dispatch(first))).toBe('done')
        expect(await test.runtime.execute(later)).toBe('done')
        expect(fixture.respond).toHaveBeenCalledTimes(2)
        const turns = await test.repository.query<ConversationTurn>(test.partition, 'TURN#')
        expect(turns.items.map(turn => turn.state)).toEqual(['completed', 'completed'])
    })

    it('stops new work and leaves another author queued until explicit resume', async () => {
        const operations: ConversationMediaOperations = {
            advance: async () => ({
                pending: false,
                completed: [],
            }),
            acknowledge: async () => {},
            cancel: vi.fn(async () => {}),
        }
        const test = await runtimeFixture([], operations)
        let queued!: ConversationAcknowledgement
        fixture.respond.mockImplementation(async () => {
            if (fixture.respond.mock.calls.length === 1) {
                queued = await test.service.submit(test.request('queued', 'Discuss the next step.', { midRunPolicy: 'queue' }), 'other')
                const meta = await test.meta()
                await test.service.stop({
                    protocolVersion: 1,
                    workspaceId: 'workspace',
                    conversationAssetId: meta.conversationAssetId,
                    runId: meta.run!.runId,
                    clientCommandId: 'stop',
                }, 'user')
            }

            return answer('The queued turn ran.')
        })
        const accepted = await test.service.submit(test.request('first'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('defer')
        const stopped = await test.meta()
        expect(stopped).toMatchObject({
            queuePaused: true,
            run: { state: 'stopped' },
        })
        expect(operations.cancel).toHaveBeenCalledOnce()
        expect(fixture.respond).toHaveBeenCalledOnce()
        expect(await test.runtime.execute(await test.dispatch(queued))).toBe('defer')
        await test.service.queue({
            protocolVersion: 1,
            workspaceId: 'workspace',
            conversationAssetId: stopped.conversationAssetId,
            expectedRevision: stopped.queueRevision,
            clientCommandId: 'resume',
            action: 'resume',
            turnIds: [],
        }, 'other')
        expect(await test.runtime.execute(await test.dispatch(queued))).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(test.metrics.authorizeRequest.mock.calls.at(-1)?.[0]).toMatchObject({ userId: 'other' })
    })

    it('allows another author to stop first and executes their message under their own account scope', async () => {
        const operations: ConversationMediaOperations = {
            advance: async () => ({
                pending: false,
                completed: [],
            }),
            acknowledge: async () => {},
            cancel: vi.fn(async () => {}),
        }
        const test = await runtimeFixture([], operations)
        let replacement!: ConversationAcknowledgement
        fixture.respond.mockImplementation(async () => {
            if (fixture.respond.mock.calls.length === 1)
                replacement = await test.service.submit(test.request('replacement', 'Start over with discussion.', { midRunPolicy: 'stop-first' }), 'other')

            return answer('Starting over.')
        })
        const accepted = await test.service.submit(test.request('first'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('defer')
        expect((await test.meta()).run?.state).toBe('stopped')
        expect(operations.cancel).toHaveBeenCalledOnce()
        expect(await test.runtime.execute(await test.dispatch(replacement))).toBe('done')
        expect((await test.meta()).run?.state).toBe('completed')
        expect(test.metrics.authorizeRequest.mock.calls.at(-1)?.[0]).toMatchObject({ userId: 'other' })
    })
})

describe('registered domain experts in the native conversation graph', () => {
    it('runs an isolated tool loop with shared metering and hides its intermediate text', async () => {
        const execute = vi.fn(async () => ({
            status: 'completed',
            data: { prepared: true },
        }))
        const test = await runtimeFixture([{
            name: 'prepare_test_media',
            description: 'Prepare the requested media.',
            intent: 'execute',
            operationFamilies: ['image'],
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {},
            },
            execute,
        }], undefined, {}, [], [{
            kind: 'expert',
            name: 'test-media-expert',
            description: 'Complete a bounded media task.',
            operationFamilies: ['image'],
            runtime: {
                kind: 'agent',
                instructions: 'Use the registered preparation tool, then return its result.',
                toolNames: ['prepare_test_media'],
                skillIds: [],
            },
        }])
        fixture.respond.mockResolvedValueOnce(response([{
            type: 'tool_use',
            id: 'delegate-1',
            name: 'delegate_expert',
            input: {
                expertName: 'test-media-expert',
                task: 'Prepare the requested media.',
                sourceAssetIds: [],
            },
        }])).mockResolvedValueOnce(response([{
            type: 'tool_use',
            id: 'prepare-1',
            name: 'prepare_test_media',
            input: {},
        }])).mockResolvedValueOnce(answer('Private specialist result.')).mockResolvedValueOnce(answer('The requested media is prepared.'))
        const accepted = await test.service.submit(test.request('expert-task', 'Prepare the requested media.'), 'user')
        expect(await test.runtime.execute(await test.dispatch(accepted))).toBe('done')
        expect(execute).toHaveBeenCalledOnce()
        expect(fixture.respond).toHaveBeenCalledTimes(4)
        expect((await test.meta()).run).toMatchObject({
            state: 'completed',
            budget: {
                modelCalls: 4,
                specialistCalls: 1,
                toolCalls: 2,
            },
        })
        expect(test.metrics.authorizeRequest).toHaveBeenCalledTimes(4)
        const calls = test.metrics.authorizeRequest.mock.calls.map(([request]) => request as unknown as { workflowId: string })
        expect(new Set(calls.map(call => call.workflowId)).size).toBe(4)
        const messages = await test.repository.query<ConversationMessage>(test.partition, 'MESSAGE#')
        const visible = messages.items.filter(message => message.role === 'assistant').map(message => message.text).join('\n')
        expect(visible).toContain('The requested media is prepared.')
        expect(visible).not.toContain('Private specialist result.')
    })
})
