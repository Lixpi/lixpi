import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    STREAM_STATUS,
    type MediaGenerationRunMeta,
    type ProviderName,
} from '@lixpi/constants'

import * as debugTools from '@lixpi/debug-tools'
import {
    ProviderUsageClient,
    UsageReporter,
    type ProviderUsageRecordRequest,
    type ProviderUsageTransport,
} from '@lixpi/usage-reporter'

const capabilityOutputFinalizerMocks = vi.hoisted(() => ({
    finalize: vi.fn(),
    discard: vi.fn(),
}))

vi.mock('../../capability-system/capability-output-finalizer.ts', () => ({
    finalizePendingCapabilityOutputsForState: capabilityOutputFinalizerMocks.finalize,
    discardPendingCapabilityOutputsForState: capabilityOutputFinalizerMocks.discard,
}))

import {
    BaseProvider,
    type BaseProviderDeps,
} from '@lixpi/agent-runtime/media/providers/base-provider'
import { ImagePublisher } from '../graph/image-publisher.ts'
import { StreamPublisher } from '../graph/stream-publisher.ts'
import {
    type AiModelMetaInfo,
    type ProviderState,
} from '@lixpi/agent-runtime/media/graph/state'
import { validateImagePrompt } from '@lixpi/agent-runtime/media/tools/image-generation'
import { MediaGenerationRequestService } from '../../services/media-generation-request-service.ts'
import { AccountRequestScopes,AccountRequestScope } from '../../services/account-request-scopes.ts'
import { AccountAdmissionRuntime } from '../../services/account-admission-runtime.ts'
import { createMediaTestApplication } from '../testing/media-application.ts'

type Published = {
    subject: string
    payload: any
}

const makeFakeNats = () => {
    const published: Published[] = []
    let nextStreamSeq = 0
    const fake = {
        publish: (subject: string, payload: any) => void published.push({
            subject,
            payload,
        }),
        ensureJetStreamStream: vi.fn(async () => undefined),
        publishJetStream: vi.fn(async () => {
            nextStreamSeq += 1

            return { seq: nextStreamSeq }
        }),
        purgeJetStreamSubject: vi.fn(async () => undefined),
    } as any

    return {
        fake,
        published,
    }
}

const flushPipelinePublishes = async (): Promise<void> => {
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
}

const makeImageModel = (model: string): AiModelMetaInfo => ({
    provider: 'Google',
    model,
    modelVersion: model,
})

let debugInfoSpy: ReturnType<typeof vi.spyOn> | null = null
let debugWarnSpy: ReturnType<typeof vi.spyOn> | null = null
let debugErrSpy: ReturnType<typeof vi.spyOn> | null = null
let consoleInfoSpy: ReturnType<typeof vi.spyOn> | null = null

beforeEach(() => {
    capabilityOutputFinalizerMocks.finalize.mockReset()
    capabilityOutputFinalizerMocks.discard.mockReset()
    capabilityOutputFinalizerMocks.discard.mockResolvedValue(undefined)
    debugInfoSpy = vi.spyOn(debugTools, 'info').mockImplementation(() => undefined)
    debugWarnSpy = vi.spyOn(debugTools, 'warn').mockImplementation(() => undefined)
    debugErrSpy = vi.spyOn(debugTools, 'err').mockImplementation(() => undefined)
    consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
    vi.unstubAllEnvs()
    debugInfoSpy?.mockRestore()
    debugInfoSpy = null
    debugWarnSpy?.mockRestore()
    debugWarnSpy = null
    debugErrSpy?.mockRestore()
    debugErrSpy = null
    consoleInfoSpy?.mockRestore()
    consoleInfoSpy = null
})

const createFanoutState = (overrides: Partial<ProviderState> = {}): ProviderState => ({
    workspaceId: 'ws-1',
    aiChatThreadId: 'thread-1',
    instanceKey: 'ws-1:thread-1',
    provider: 'Anthropic',
    messages: [{
        role: 'user',
        content: 'Create something with reference images.',
    }],
    aiModelMetaInfo: {
        provider: 'Anthropic',
        model: 'claude-sonnet-4-6',
        modelVersion: 'claude-sonnet-4-6',
    },
    eventMeta: {},
    modelVersion: 'claude-sonnet-4-6',
    temperature: 0.7,
    streamActive: false,
    aiRequestReceivedAt: 1,
    imageSize: 'auto',
    generatedImagePrompt: 'Paint a cat with brush texture.',
    generatedVideoPrompt: undefined,
    generationRun: {
        generationRequestId: 'request-1',
        reasoningRunId: 'reasoning-1',
        reasoningModelId: 'Anthropic:claude-sonnet-4-6',
        reasoningIndex: 0,
    },
    mediaFanoutPlan: {
        generationRequestId: 'request-1',
        imageModels: [
            {
                provider: 'Google',
                model: 'gemini-2.5-flash-image',
                modelVersion: 'gemini-2.5-flash-image',
            },
            {
                provider: 'Google',
                model: 'imagen-4.0-generate-001',
                modelVersion: 'imagen-4.0-generate-001',
            },
        ],
        videoModels: [
            {
                provider: 'Google',
                model: 'veo-3.1-generate-preview',
                modelVersion: 'veo-3.1-generate-preview',
            },
            {
                provider: 'Google',
                model: 'seedance-1',
                modelVersion: 'seedance-1',
            },
        ],
        imageSize: 'auto',
    },
    ...overrides,
})

class TestProvider extends BaseProvider {
    readonly providerName: ProviderName = 'Anthropic'

    constructor(instanceKey: string, deps: BaseProviderDeps & { natsService?: any }) {
        const [workspaceId, aiChatThreadId] = instanceKey.split(':')
        super(instanceKey, {
            ...deps,
            application: createMediaTestApplication(deps.natsService, {
                workspaceId,
                aiChatThreadId,
                providerUsage: deps.providerUsage as any,
            }),
        })
        this.abortController = new AbortController()
    }

    protected async streamImpl(): Promise<Partial<ProviderState>> {
        return {}
    }

    async runImageGeneration(state: ProviderState): Promise<Partial<ProviderState>> {
        this.streamPublisher = new StreamPublisher(
            this.deps.natsService,
            state.workspaceId,
            state.aiChatThreadId,
            this.providerName,
            state.generationRun,
        )

        return this.executeImageGeneration(state)
    }

    async runVideoGeneration(state: ProviderState): Promise<Partial<ProviderState>> {
        this.streamPublisher = new StreamPublisher(
            this.deps.natsService,
            state.workspaceId,
            state.aiChatThreadId,
            this.providerName,
            state.generationRun,
        )

        return this.executeVideoGeneration(state)
    }
}

describe('incurred usage after account cancellation', () => {
    it('records measured usage with the original authority and does not repeat it during graph cleanup', async () => {
        vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'true')
        const account = {
            identityKey: 'account',
            issuer: 'issuer',
            subject: 'user-1',
            epoch: 1,
            personalOrganizationId: 'org-1',
            tokenExpiresAt: Date.now() + 60000,
        }
        const scopes = new AccountRequestScopes({ admitVerifiedToken: vi.fn(async () => account) })
        scopes.setControlAvailable(true)
        const runtime = vi.spyOn(AccountAdmissionRuntime, 'current').mockReturnValue({ scopes } as never)
        const recordUsage = vi.fn(async () => {
            expect(AccountRequestContext.current()).toBeUndefined()

            return { recorded: true }
        })
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            providerUsage: {
                enabled: true,
                recordUsage,
                completeRequest: vi.fn(),
            },
            usageReporter: { measureTextUsage: vi.fn(input => ({
                ...input,
                modelVersion: 'test-model',
                prompt: {
                    usageTokens: input.usage.promptTokens,
                    cachedTokens: 0,
                },
                completion: {
                    usageTokens: input.usage.completionTokens,
                    reasoningTokens: 0,
                },
            })) },
        } as never)
        const state = createFanoutState({
            workflowId: 'workflow',
            requestAuthorizationId: 'original-authorization',
            eventMeta: {
                userId: 'user-1',
                organizationId: 'org-1',
            },
        })
        const entered = Promise.withResolvers<(update: Partial<ProviderState>) => Promise<void>>()
        const payload = {}
        AccountRequestContext.remember(payload, {})
        const running = AccountRequestContext.runPayload(payload, async () => {
            entered.resolve((provider as any).prepareUsageSettlement(state))
            await new Promise<void>(resolve => AccountRequestContext.current()!.signal.addEventListener('abort', () => resolve(), { once: true }))
        })

        try {
            const settle = await entered.promise
            const denied = expect(running).rejects.toThrow('ACCOUNT_ADMISSION_DENIED')
            scopes.invalidate({
                identityKey: 'account',
                epoch: 2,
                state: 'blocked',
            })
            await denied
            const measured = {
                usage: {
                    promptTokens: 12,
                    completionTokens: 3,
                },
                aiVendorRequestId: 'provider-response',
                requestAuthorizationId: 'replacement',
                eventMeta: { userId: 'replacement' },
            } as Partial<ProviderState>
            await settle(measured)
            await settle(measured)
            await (provider as any).calculateUsage({
                ...state,
                ...measured,
                error: 'cancelled',
            })
            expect(recordUsage).toHaveBeenCalledOnce()
            expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({
                authorizationId: 'original-authorization',
                userId: 'user-1',
                orgId: 'org-1',
                providerRequestId: 'provider-response:workflow:tokens',
                usage: expect.objectContaining({
                    promptTokens: 12,
                    completionTokens: 3,
                }),
            }))
        } finally { runtime.mockRestore() }
    })
})

class FailingStreamProvider extends TestProvider {
    readonly providerName: ProviderName = 'Anthropic'

    protected async streamImpl(): Promise<Partial<ProviderState>> {
        throw new Error('streamer exploded')
    }
}

describe('BaseProvider image fanout errors', () => {
    it('live-publishes mirrored media router content without duplicating the shared ProseMirror mirror', async () => {
        const nats = makeFakeNats()
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1:request-1:reasoning:0', deps)
        const sharedMirror = vi.fn()
        const mediaRun: MediaGenerationRunMeta = {
            generationRequestId: 'request-1',
            reasoningRunId: 'request-1:reasoning:0',
            mediaRunId: 'request-1:reasoning:0:image:2',
            reasoningModelId: 'Anthropic:claude-sonnet-4-6',
            mediaModelId: 'OpenAI:gpt-image-2',
            mediaType: 'image',
            reasoningIndex: 0,
            mediaIndex: 2,
            variantIndex: 2,
        }
        ;(provider as any).streamPublisher = new StreamPublisher(
            nats.fake,
            'ws1',
            'thread1',
            'Anthropic',
            mediaRun,
            { proseMirrorContentMirror: sharedMirror },
        )
        ;(provider as any).streamPublisher.publishChatContent({
            status: STREAM_STATUS.IMAGE_PARTIAL,
            aiProvider: 'Anthropic',
            imageUrl: 'partial.png',
            fileId: 'partial-file',
            partialIndex: 1,
            generationRun: mediaRun,
        })
        await (provider as any).streamPublisher.drainPendingWrites()

        expect(sharedMirror).toHaveBeenCalledTimes(1)
        expect(sharedMirror).toHaveBeenCalledWith(expect.objectContaining({
            status: STREAM_STATUS.IMAGE_PARTIAL,
            imageUrl: 'partial.png',
            generationRun: mediaRun,
        }))
        expect(nats.published).toHaveLength(1)
        expect(nats.published[0]?.payload.content).toMatchObject({
            status: STREAM_STATUS.IMAGE_PARTIAL,
            imageUrl: 'partial.png',
            fileId: 'partial-file',
            partialIndex: 1,
            generationRun: mediaRun,
        })
    })

    it('keeps explicit ProseMirror-only content off the live response stream', async () => {
        const nats = makeFakeNats()
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1:request-1:reasoning:0', deps)
        const sharedMirror = vi.fn()
        ;(provider as any).streamPublisher = new StreamPublisher(
            nats.fake,
            'ws1',
            'thread1',
            'Anthropic',
            undefined,
            { proseMirrorContentMirror: sharedMirror },
        )
        ;(provider as any).streamPublisher.publishProseMirrorContent({
            status: STREAM_STATUS.STREAMING,
            aiProvider: 'Anthropic',
            text: 'shared reasoning text',
        })
        await (provider as any).streamPublisher.drainPendingWrites()

        expect(sharedMirror).not.toHaveBeenCalled()
        expect(nats.published).toHaveLength(0)
    })

    it('publishes IMAGE_ERROR for the failed media child while returning successful siblings', async () => {
        const nats = makeFakeNats()
        const runImageRouter = vi.fn(async (state: ProviderState): Promise<Partial<ProviderState>> => {
            if (state.generationRun?.mediaIndex === 0)
                return { error: 'Google image model returned no inline image data.' }

            return { generatedImages: ['final-image-base64'] }
        })
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)
        const generationRun: MediaGenerationRunMeta = {
            generationRequestId: 'request-1',
            reasoningRunId: 'reasoning-1',
            reasoningModelId: 'Anthropic:claude-sonnet-4-6',
            reasoningIndex: 0,
        }
        const state = {
            workspaceId: 'ws1',
            aiChatThreadId: 'thread1',
            instanceKey: 'ws1:thread1',
            provider: 'Anthropic',
            modelVersion: 'claude-sonnet-4-6',
            aiModelMetaInfo: makeImageModel('claude-sonnet-4-6'),
            messages: [{
                role: 'user',
                content: 'Make an image.',
            }],
            generatedImagePrompt: 'Make an image.',
            imageSize: 'auto',
            generationRun,
            mediaFanoutPlan: {
                generationRequestId: 'request-1',
                imageModels: [
                    makeImageModel('gemini-2.5-flash-image'),
                    makeImageModel('gemini-2.5-flash-image-preview'),
                ],
                videoModels: [],
                imageSize: 'auto',
            },
            eventMeta: {},
        } as ProviderState

        const result = await provider.runImageGeneration(state)
        await flushPipelinePublishes()

        expect(result).toEqual({ generatedImages: ['final-image-base64'] })
        expect(runImageRouter).toHaveBeenCalledTimes(2)
        const imageErrorEvents = nats.published.filter((item) => item.payload.content.status === STREAM_STATUS.IMAGE_ERROR)
        expect(imageErrorEvents).toHaveLength(1)
        expect(imageErrorEvents[0]?.payload.content).toMatchObject({
            status: STREAM_STATUS.IMAGE_ERROR,
            aiProvider: 'Anthropic',
            error: 'Google image model returned no inline image data.',
            generationRun: {
                generationRequestId: 'request-1',
                reasoningRunId: 'reasoning-1',
                mediaRunId: 'reasoning-1:image:0',
                mediaModelId: 'Google:gemini-2.5-flash-image',
                mediaType: 'image',
                mediaIndex: 0,
                variantIndex: 0,
            },
        })
    })
})

describe('BaseProvider request validation', () => {
    it('requires an organization before constructing media publishers', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)

        await expect(provider.process({})).rejects.toThrow('Provider request is missing organizationId')
    })

    it('clears transient media in the provider terminal cleanup path', async () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const clearTransientMedia = vi.spyOn(ImagePublisher.prototype, 'clearTransientMedia').mockResolvedValue(undefined)
        ;(provider as any).app = {
            invoke: vi.fn(async (initialState: ProviderState) => initialState),
        }

        await provider.process({
            organizationId: 'organization-1',
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude',
                modelVersion: 'claude',
            },
            messages: [],
        })

        expect(clearTransientMedia).toHaveBeenCalledOnce()
    })

    it('resolves typed image references once before every image-provider workflow', async () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const invoke = vi.fn(async (initialState: ProviderState) => initialState)
        ;(provider as any).app = { invoke }

        const result = await provider.process({
            organizationId: 'organization-1',
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            aiModelMetaInfo: {
                provider: 'OpenAI',
                model: 'gpt-image-1-mini',
                modelVersion: 'gpt-image-1-mini',
                imageReferenceCapabilities: {
                    maxReferenceImages: 16,
                    maxIdentityReferenceImages: 5,
                    conditioningModes: ['edit', 'identity', 'style'],
                    inputFidelity: 'standard',
                    supportsIterativeEdit: true,
                    supportsMask: true,
                    supportsStructureControl: false,
                    supportsPoseControl: false,
                    supportsDeterministicSeed: false,
                    maxOutputPixels: 1572864,
                    supportedAspectRatios: ['1:1', '3:2', '2:3'],
                },
            },
            messages: [{
                role: 'user',
                content: 'Create a character sheet.',
            }],
            enableImageGeneration: true,
            imageGenerationReferences: [{
                url: 'data:image/png;base64,c291cmNl',
                role: 'edit-target-identity',
                fileName: 'EDIT_TARGET_IDENTITY_FACE',
            }],
        })

        expect(invoke).toHaveBeenCalledOnce()
        expect(result.resolvedImageGenerationReferences).toEqual([
            expect.objectContaining({
                role: 'edit-target-identity',
                fileName: 'EDIT_TARGET_IDENTITY_FACE.png',
                mediaType: 'image/png',
                byteLength: 6,
                bytes: Buffer.from('source'),
            }),
        ])
    })

    it('preserves the shared preflight Capability plan and image prompt for a reasoning child', async () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const invoke = vi.fn(async (initialState: ProviderState) => initialState)
        ;(provider as any).app = { invoke }
        const plan = {
            kind: 'character-sheet',
            capabilityRunId: 'character-run-1',
        } as any

        await provider.process({
            organizationId: 'organization-1',
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude',
                modelVersion: 'claude',
            },
            imageModelMetaInfo: makeImageModel('gemini-2.5-flash-image'),
            messages: [{
                role: 'user',
                content: 'Create a character sheet.',
            }],
            generatedImagePrompt: 'Create a character sheet.',
            mediaCapability: {
                handle: 'plan',
                toolDefinitions: [],
                requiredOnlyOutputIds: [],
                mediaKind: plan.kind,
            },
        })

        expect(invoke).toHaveBeenCalledWith(
            expect.objectContaining({
                generatedImagePrompt: 'Create a character sheet.',
                mediaCapability: {
                    handle: 'plan',
                    toolDefinitions: [],
                    requiredOnlyOutputIds: [],
                    mediaKind: plan.kind,
                },
            }),
            expect.anything(),
        )
    })

    it('preserves video configuration and the reasoning model negative prompt in provider state', async () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const invoke = vi.fn(async (initialState: ProviderState) => initialState)
        ;(provider as any).app = { invoke }

        await provider.process({
            organizationId: 'organization-1',
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            aiModelMetaInfo: {
                provider: 'BytePlus',
                model: 'seedance',
                modelVersion: 'seedance',
            },
            messages: [{
                role: 'user',
                content: 'Animate the subject.',
            }],
            enableVideoGeneration: true,
            videoGenerationConfig: {
                generateAudio: 'false',
                outputFormat: 'mov',
            },
            generatedVideoNegativePrompt: 'no subtitles',
        })

        expect(invoke).toHaveBeenCalledWith(
            expect.objectContaining({
                videoGenerationConfig: {
                    generateAudio: 'false',
                    outputFormat: 'mov',
                },
                generatedVideoNegativePrompt: 'no subtitles',
            }),
            expect.anything(),
        )
    })

    it('denies a run whose spend cannot be authorized before resolving or persisting media lineage', async () => {
        const nats = makeFakeNats()
        const authorizeRequest = vi.fn().mockResolvedValue({
            authorized: false,
            reason: 'metrics_unreachable',
        })
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
            providerUsage: {
                enabled: true,
                authorizeRequest,
            },
        } as BaseProviderDeps)
        const planMediaBranchLineage = vi.spyOn(provider as any, 'planMediaBranchLineage')
        const streamTokens = vi.spyOn(provider as any, 'streamTokens')

        const result = await provider.process({
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude',
                modelVersion: 'claude',
            },
            messages: [{
                role: 'user',
                content: 'make a picture',
            }],
            enableImageGeneration: true,
            eventMeta: {
                userId: 'user-1',
                organizationId: 'organization-1',
            },
        })

        expect(result.error).toContain('metrics_unreachable')
        expect(authorizeRequest).toHaveBeenCalledOnce()
        expect(planMediaBranchLineage).not.toHaveBeenCalled()
        expect(streamTokens).not.toHaveBeenCalled()
        expect(result.error).toContain('metrics_unreachable')
    })

    it.each(['denied', 'unavailable', 'malformed'])(
        'stops provider transport when the real usage client receives %s authorization',
        async outcome => {
            const request = vi.fn<ProviderUsageTransport['request']>()

            if (outcome === 'unavailable')
                request.mockRejectedValue(new Error('metrics timeout'))
            else
                request.mockResolvedValue(outcome === 'denied' ? { authorized: false } : {})

            const provider = new TestProvider('ws-1:thread-1', {
                natsService: makeFakeNats().fake,
                usageReporter: {} as any,
                runImageRouter: vi.fn(),
                runVideoRouter: vi.fn(),
                providerUsage: new ProviderUsageClient({ request }, {
                    enabled: true,
                    requestTimeoutMs: 3000,
                    denyRequestWhenAuthorizationUnavailable: true,
                }),
            } as BaseProviderDeps)
            const streamTokens = vi.spyOn(provider as any, 'streamTokens')
            const result = await provider.process({
                workspaceId: 'ws-1',
                aiChatThreadId: 'thread-1',
                aiModelMetaInfo: {
                    provider: 'Anthropic',
                    model: 'metrics-test-model',
                    modelVersion: 'metrics-test-model',
                },
                messages: [{
                    role: 'user',
                    content: 'A synthetic metrics authorization test.',
                }],
                eventMeta: {
                    userId: 'user-1',
                    organizationId: 'organization-1',
                },
            })

            expect(result.error).toContain(outcome === 'denied' ? 'request_denied' : 'authorization_unavailable')
            expect(request).toHaveBeenCalledOnce()
            expect(request.mock.calls[0]?.[0]).toBe('metrics.provider.request.authorize')
            expect(streamTokens).not.toHaveBeenCalled()
            expect(result.error).toContain(outcome === 'denied' ? 'request_denied' : 'authorization_unavailable')
        },
    )

    it('validates required model and thread identity fields', async () => {
        const deps = {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {
                measureTextUsage: vi.fn(),
                measureImageUsage: vi.fn(),
                measureVideoUsage: vi.fn(),
            } as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps

        const provider = new TestProvider('ws-1:thread-1', deps)
        const baseState = {
            messages: [{
                role: 'user',
                content: 'make it blue',
            }],
            aiModelMetaInfo: {},
            eventMeta: {},
            workspaceId: '',
            aiChatThreadId: '',
            instanceKey: 'ws-1:thread-1',
            provider: 'Anthropic',
            modelVersion: '',
            temperature: 0.7,
            streamActive: false,
            aiRequestReceivedAt: Date.now(),
        } as ProviderState

        await expect((provider as any).validateRequest(baseState)).rejects.toThrow('modelVersion is required')
        await expect((provider as any).validateRequest({
            ...baseState,
            modelVersion: 'claude',
            workspaceId: 'ws-1',
        })).rejects.toThrow('aiChatThreadId is required')
    })

    it('returns provider state with validation errors without throwing from process', async () => {
        const deps = {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {
                measureTextUsage: vi.fn(),
                measureImageUsage: vi.fn(),
                measureVideoUsage: vi.fn(),
            } as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps

        const provider = new TestProvider('ws-1:thread-1', deps)
        const result = await provider.process({
            organizationId: 'organization-1',
            workspaceId: 'ws-1',
            aiChatThreadId: '',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'Claude',
                modelVersion: 'claude',
            },
            messages: [{
                role: 'user',
                content: 'make it green',
            }],
        })

        expect(result.error).toBe('aiChatThreadId is required')
        expect(result.streamActive).toBe(false)
    })
})

describe('BaseProvider routing', () => {
    it('prioritizes generate_video over generate_image when both prompts exist', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })

        expect((provider as any).routeAfterStream({
            generatedImagePrompt: 'paint',
            generatedVideoPrompt: 'animate',
        } as any))
            .toBe('generate_video')
        expect((provider as any).routeAfterStream({ generatedImagePrompt: 'paint' } as any)).toBe('generate_image')
        expect((provider as any).routeAfterStream({} as any)).toBe('skip')
    })

    it('routes a required Capability media plan to image generation without a model tool call', () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const state = {
            mediaCapability: {
                handle: 'plan',
                toolDefinitions: [],
                requiredOnlyOutputIds: [],
                mediaKind: 'character-sheet',
            },
            imageModelVersion: 'gpt-image-2',
        } as ProviderState

        expect((provider as any).routeAfterStream(state)).toBe('generate_image')
        expect((provider as any).shouldGenerateImage(state)).toBe('generate_image')
    })

    it('suppresses duplicate provider generation after a required Capability produced an output Asset', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        const state = {
            capabilityOutputAssetIds: ['asset-character-sheet'],
            generationRun: {
                requestKind: 'single-media',
                generationRequestId: 'request-1',
            },
            generatedImagePrompt: 'duplicate image',
            generatedVideoPrompt: 'duplicate video',
            imageModelVersion: 'image-model',
            videoModelVersion: 'video-model',
        } as ProviderState
        const completeRequest = vi.fn()
        ;(provider as any).streamPublisher = {
            mediaGenerationRequestComplete: completeRequest,
        } as StreamPublisher

        expect((provider as any).routeAfterStream(state)).toBe('skip')
        expect(completeRequest).toHaveBeenCalledWith('request-1')
        expect((provider as any).shouldGenerateImage(state)).toBe('skip')
    })

    it('streams the assistant response but skips media lineage after a Capability Artifact owns the turn output', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        const streamImpl = vi.spyOn(provider as any, 'streamImpl')
        const state = {
            capabilityOutputAssetIds: ['asset-fixture-artifact'],
            capabilityOutputMediaAssetIds: [],
            enableImageGeneration: false,
            enableVideoGeneration: false,
            imageModelVersion: 'image-model',
            videoModelVersion: 'video-model',
        } as ProviderState

        await expect((provider as any).streamTokens(state)).resolves.toMatchObject({
            streamActive: false,
        })
        await expect((provider as any).planMediaBranchLineage(state)).resolves.toEqual({})
        expect(streamImpl).toHaveBeenCalledOnce()
    })

    it('assigns a stable generation run before a model-required Capability Tool executes', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        const setGenerationRun = vi.fn()
        ;(provider as any).streamPublisher = { setGenerationRun } as any
        const streamImpl = vi.spyOn(provider as any, 'streamImpl')
        const state = {
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            instanceKey: 'ws-1:thread-1',
            provider: 'Anthropic',
            modelVersion: 'claude-haiku-4-5',
            messages: [{
                role: 'user',
                content: 'Create the timeline',
            }],
            aiModelMetaInfo: { model: 'claude-haiku-4-5' },
            eventMeta: {},
            mediaCapability: {
                handle: 'plan',
                toolDefinitions: [],
                requiredOnlyOutputIds: ['fixture-artifact'],
            },
        } as ProviderState

        const update = await (provider as any).streamTokens(state)

        expect(state.generationRun).toMatchObject({
            requestKind: 'single-media',
            reasoningModelId: 'Anthropic:claude-haiku-4-5',
            reasoningIndex: 0,
        })
        expect(state.generationRun?.generationRequestId).toMatch(/^media-/)
        expect(state.generationRun?.reasoningRunId).toBe(
            `${state.generationRun?.generationRequestId}:reasoning:0`,
        )
        expect(setGenerationRun).toHaveBeenCalledWith(state.generationRun)
        expect(streamImpl).toHaveBeenCalledWith(expect.objectContaining({
            generationRun: state.generationRun,
        }))
        expect(update).toMatchObject({ generationRun: state.generationRun })
    })

    it('requests staged Capability Artifact publication only after the response stream has drained', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        const order: string[] = []
        capabilityOutputFinalizerMocks.finalize.mockImplementation(async () => {
            order.push('finalize')

            return [{
                canvasGeometry: {
                    layoutRevision: 2,
                    nodes: [],
                },
                generationRun: { generationRequestId: 'request-1' },
            }]
        })
        ;(provider as any).streamPublisher = {
            drainPendingWrites: vi.fn(async () => void order.push('drain')),
            finishProseMirrorConversation: vi.fn(async () => void order.push('finish-conversation')),
            canvasGeometryResolved: vi.fn(() => void order.push('publish')),
            end: vi.fn(() => void order.push('end')),
        }
        const state = {
            workspaceId: 'ws-1',
            aiChatThreadId: 'thread-1',
            eventMeta: {
                userId: 'user-1',
                organizationId: 'organization-1',
            },
            pendingCapabilityOutputFinalizations: [{
                capabilityId: 'fixture-artifact',
                capabilityRunId: 'run-1',
                assetId: 'artifact-1',
                input: {},
                variant: { axis: 'reasoning-model' },
                generationRun: { generationRequestId: 'request-1' },
            }],
        } as ProviderState

        await (provider as any).streamTokens(state)

        expect(order).toEqual([
            'drain',
            'end',
            'drain',
            'finish-conversation',
            'finalize',
            'drain',
        ])
        expect(state.pendingCapabilityOutputFinalizations).toEqual([])
    })

    it('discards a staged Capability Artifact when the response continuation fails', async () => {
        const provider = new FailingStreamProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        ;(provider as any).streamPublisher = {
            error: vi.fn(),
            end: vi.fn(),
            drainPendingWrites: vi.fn(),
            completeKnownMediaGenerationRequests: vi.fn(),
        }
        const state = {
            pendingCapabilityOutputFinalizations: [{
                capabilityId: 'fixture-artifact',
                capabilityRunId: 'run-1',
                assetId: 'artifact-1',
                input: {},
                variant: { axis: 'reasoning-model' },
                generationRun: { generationRequestId: 'request-1' },
            }],
        } as ProviderState

        await (provider as any).streamTokens(state)

        expect(capabilityOutputFinalizerMocks.discard).toHaveBeenCalledWith(expect.objectContaining({
            pendingCapabilityOutputFinalizations: [expect.objectContaining({ assetId: 'artifact-1' })],
        }))
        expect(capabilityOutputFinalizerMocks.finalize).not.toHaveBeenCalled()
        expect(state.pendingCapabilityOutputFinalizations).toEqual([])
    })

    it('emits MEDIA_GENERATION_SKIPPED when lineage is planned but no media prompt was generated', () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        ;(provider as any).streamPublisher = new StreamPublisher(
            nats.fake,
            'ws-1',
            'thread-1',
            'Anthropic',
        )
        const skippedSpy = vi.spyOn((provider as any).streamPublisher, 'mediaGenerationSkipped')

        expect((provider as any).routeAfterStream({
            mediaBranchLineagePlan: { generationRequestId: 'request-matrix-1' },
        } as any)).toBe('skip')

        expect(skippedSpy).toHaveBeenCalledTimes(1)
        expect(skippedSpy).toHaveBeenCalledWith('request-matrix-1')
    })

    it('does not emit MEDIA_GENERATION_SKIPPED when no lineage plan is available', () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })

        expect((provider as any).routeAfterStream({} as any)).toBe('skip')
        expect((provider as any).streamPublisher).toBeUndefined()
    })

    it('does not call MEDIA_GENERATION_SKIPPED when lineage is not available', () => {
        const nats = makeFakeNats()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        })
        ;(provider as any).streamPublisher = new StreamPublisher(
            nats.fake,
            'ws-1',
            'thread-1',
            'Anthropic',
        )
        const skippedSpy = vi.spyOn((provider as any).streamPublisher, 'mediaGenerationSkipped')

        expect((provider as any).routeAfterStream({} as any)).toBe('skip')
        expect(skippedSpy).not.toHaveBeenCalled()
    })
})

describe('BaseProvider provider-safe media prompts', () => {
    const providerSafeMediaIntent = {
        bindings: [{
            alias: 'REFERENCE_1',
            displayNameSnapshot: 'Robert James',
            forbiddenNameVariants: ['Robert James'],
        }],
        forbiddenNameVariants: ['Robert James'],
    } as ProviderState['providerSafeMediaIntent']

    it('sanitizes a reasoning-model image prompt before graph state advances to lineage planning', async () => {
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        vi.spyOn(provider as any, 'streamImpl').mockResolvedValue({
            generatedImagePrompt: 'Create a cinematic shot where Robert James walks through the alley.',
        })

        const update = await (provider as any).streamTokens({
            providerSafeMediaIntent,
        } as ProviderState)

        expect(update.generatedImagePrompt).toBe(
            'Create a cinematic shot where REFERENCE_1 walks through the alley.',
        )
    })

    it('sanitizes the final image prompt again at provider dispatch', async () => {
        const runImageRouter = vi.fn(async () => ({ generatedImages: ['generated-image'] }))
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        const state = createFanoutState({
            mediaFanoutPlan: undefined,
            imageModelMetaInfo: {
                provider: 'OpenAI',
                model: 'gpt-image-2',
                modelVersion: 'gpt-image-2',
            },
            imageProviderName: 'OpenAI',
            generatedImagePrompt: 'Create a cinematic shot where Robert James walks through the alley.',
            providerSafeMediaIntent,
        })

        await expect(provider.runImageGeneration(state)).resolves.toEqual({
            generatedImages: ['generated-image'],
        })
        expect(runImageRouter).toHaveBeenCalledWith(
            expect.objectContaining({
                generatedImagePrompt: 'Create a cinematic shot where REFERENCE_1 walks through the alley.',
            }),
            expect.any(Object),
        )
    })

    it('sanitizes generated and configured negative prompts before video-provider dispatch', async () => {
        const runVideoRouter = vi.fn(async () => ({ generatedVideos: ['generated-video'] }))
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter,
        } as BaseProviderDeps)
        const state = createFanoutState({
            mediaFanoutPlan: undefined,
            generatedVideoPrompt: 'Animate REFERENCE_1 walking through the alley.',
            generatedVideoNegativePrompt: 'Do not render Robert James as text.',
            videoGenerationConfig: {
                negativePrompt: 'No captions naming Robert James.',
            },
            providerSafeMediaIntent,
        })

        await expect(provider.runVideoGeneration(state)).resolves.toEqual({
            generatedVideos: ['generated-video'],
        })
        expect(runVideoRouter).toHaveBeenCalledWith(
            expect.objectContaining({
                generatedVideoNegativePrompt: 'Do not render REFERENCE_1 as text.',
                videoGenerationConfig: {
                    negativePrompt: 'No captions naming REFERENCE_1.',
                },
            }),
            expect.any(Object),
        )
    })
})

describe('BaseProvider fanout', () => {
    it('returns successful image fanout results while emitting an image error event for failures', async () => {
        const nats = makeFakeNats()
        const runImageRouter = vi.fn(async (state: ProviderState): Promise<Partial<ProviderState>> => {
            if (state.generationRun?.mediaIndex === 0)
                return { error: 'Google image model returned no inline image data.' }

            return { generatedImages: ['final-image-base64'] }
        })
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState())
        await flushPipelinePublishes()

        expect(result).toEqual({ generatedImages: ['final-image-base64'] })
        expect(runImageRouter).toHaveBeenCalledTimes(2)
        const imageErrorEvents = nats.published.filter((item) => item.payload.content.status === STREAM_STATUS.IMAGE_ERROR)
        expect(imageErrorEvents).toHaveLength(1)
        expect(imageErrorEvents[0]?.payload.content).toMatchObject({
            status: STREAM_STATUS.IMAGE_ERROR,
            aiProvider: 'Anthropic',
            error: 'Google image model returned no inline image data.',
            generationRun: {
                generationRequestId: 'request-1',
                reasoningRunId: 'reasoning-1',
                mediaRunId: 'reasoning-1:image:0',
                mediaModelId: 'Google:gemini-2.5-flash-image',
                mediaType: 'image',
                mediaIndex: 0,
                variantIndex: 0,
            },
        })
    })

    it('keeps successful fanout results when a sibling model throws and does not emit top-level error', async () => {
        const nats = makeFakeNats()
        const runImageRouter = vi.fn(async (state: ProviderState): Promise<Partial<ProviderState>> => {
            if (state.generationRun?.mediaIndex === 0)
                throw new Error('image provider crashed')

            return { generatedImages: ['final-image-base64'] }
        })

        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState())
        await flushPipelinePublishes()

        expect(result).toEqual({ generatedImages: ['final-image-base64'] })
        expect(runImageRouter).toHaveBeenCalledTimes(2)
        const topLevelErrors = nats.published.filter((item) => item.payload?.content?.status === STREAM_STATUS.ERROR)
        expect(topLevelErrors).toHaveLength(0)
    })

    it('returns successful video fanout results while emitting a video error event for failures', async () => {
        const nats = makeFakeNats()
        const runVideoRouter = vi.fn(async (state: ProviderState): Promise<Partial<ProviderState>> => {
            if (state.generationRun?.mediaIndex === 0)
                return { error: 'Google video provider timed out.' }

            return { generatedVideos: ['final-video-url'] }
        })
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter,
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState({
            generatedImagePrompt: undefined,
            generatedVideoPrompt: 'Animate this cat in a loop.',
        }))
        await flushPipelinePublishes()

        expect(result).toEqual({ generatedVideos: ['final-video-url'] })
        expect(runVideoRouter).toHaveBeenCalledTimes(2)
        const videoErrorEvents = nats.published.filter((item) => item.payload.content.status === STREAM_STATUS.ERROR)
        expect(videoErrorEvents).toHaveLength(0)
    })

    it('fans out a typed Capability media plan when the reasoning model emitted no image prompt', async () => {
        const runImageRouter = vi.fn(async () => ({ generatedImages: ['character-sheet'] }))
        const provider = new TestProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)

        const result = await provider.runImageGeneration(createFanoutState({
            generatedImagePrompt: undefined,
            generatedVideoPrompt: undefined,
            mediaCapability: {
                handle: 'plan',
                toolDefinitions: [],
                requiredOnlyOutputIds: [],
                mediaKind: 'character-sheet',
            },
        }))

        expect(runImageRouter).toHaveBeenCalledTimes(2)
        expect(result.generatedImages).toEqual(['character-sheet', 'character-sheet'])
    })

    it('returns an aggregated error when every media fanout attempt fails', async () => {
        const nats = makeFakeNats()
        const runImageRouter = vi.fn(async (): Promise<Partial<ProviderState>> => ({
            error: 'Image model unavailable',
        }))

        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter,
            runVideoRouter: vi.fn(),
        } as unknown as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState({
            generatedVideoPrompt: undefined,
            generatedImagePrompt: 'Render with all models failing',
        }))
        await flushPipelinePublishes()

        expect(result).toMatchObject({ error: 'Image model unavailable' })
        expect(runImageRouter).toHaveBeenCalledTimes(2)

        const topLevelErrors = nats.published.filter((item) => item.payload?.content?.status === STREAM_STATUS.ERROR)
        expect(topLevelErrors).toHaveLength(1)
        expect(topLevelErrors[0]?.payload.content).toMatchObject({
            status: STREAM_STATUS.ERROR,
            aiProvider: 'Anthropic',
            text: 'Image model unavailable',
            generationRun: expect.objectContaining({
                generationRequestId: 'request-1',
                reasoningRunId: 'reasoning-1',
                reasoningModelId: 'Anthropic:claude-sonnet-4-6',
                reasoningIndex: 0,
            }),
        })
    })

    it('does not fan out when generationRun is missing, even if fanout plans exist', async () => {
        const deps = {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(async () => ({ generatedImages: ['fallback-image'] })),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState({
            generationRun: undefined,
            generatedVideoPrompt: undefined,
        }))

        expect(result).toEqual({ generatedImages: ['fallback-image'] })
        expect(deps.runImageRouter as any).toHaveBeenCalledTimes(1)
        expect(deps.runVideoRouter as any).not.toHaveBeenCalled()
    })

    it('fans out to both selected media modalities when both prompts are present', async () => {
        const deps = {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(async () => ({ generatedImages: ['image-result'] })),
            runVideoRouter: vi.fn(async () => ({ generatedVideos: ['only-video'] })),
        } as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const result = await provider.runImageGeneration(createFanoutState({
            generatedVideoPrompt: 'Animate this in motion.',
            generatedImagePrompt: 'Paint this reference.',
        }))

        expect(result).toEqual({
            generatedImages: ['image-result', 'image-result'],
            generatedVideos: ['only-video', 'only-video'],
            error: undefined,
            errorCode: undefined,
            errorType: undefined,
        })
        expect(deps.runVideoRouter as any).toHaveBeenCalledTimes(2)
        expect(deps.runImageRouter as any).toHaveBeenCalledTimes(2)
    })
})

describe('BaseProvider image fanout prompt validation', () => {
    it('rejects an over-limit prompt unchanged without invoking another model', async () => {
        const nats = makeFakeNats()
        const deps = {
            natsService: nats.fake,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(async () => ({ generatedImages: ['ok'] })),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps
        const provider = new TestProvider('ws1:thread1', deps)

        const state = createFanoutState({
            generatedImagePrompt: 'this prompt is intentionally and clearly too long for this model',
            imageModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude-sonnet-4-6',
                modelVersion: 'claude-sonnet-4-6',
                imagePromptMaxChars: 5,
            } as any,
            imageModelVersion: 'claude-sonnet-4-6',
            imageProviderName: 'Anthropic',
        } as any)

        const result = await (provider as any).validateImageFanoutPrompt(state)

        const expectedError = validateImagePrompt(
            'this prompt is intentionally and clearly too long for this model',
            state.imageModelMetaInfo,
            state.imageProviderName,
        )

        expect(result).toEqual({ error: expectedError })
        expect((provider as any).rewriteImagePromptToFitLimit).toBeUndefined()
    })
})

describe('BaseProvider streamTokens failure path', () => {
    it('returns terminal error metadata and marks stream as finished when streamImpl throws', async () => {
        const provider = new FailingStreamProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)

        const streamError = vi.fn()
        const streamEnd = vi.fn()
        ;(provider as any).streamPublisher = {
            error: streamError,
            end: streamEnd,
        } as any

        const update = await (provider as any).streamTokens({
            workspaceId: 'ws1',
            aiChatThreadId: 'thread1',
            instanceKey: 'ws1:thread1',
            provider: 'Anthropic',
            modelVersion: 'claude-sonnet-4-6',
            messages: [{
                role: 'user',
                content: 'make fire',
            }],
            streamActive: false,
            aiRequestReceivedAt: 1,
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude',
                modelVersion: 'claude',
            },
            eventMeta: {},
            temperature: 0.7,
            imageSize: 'auto',
        } as any)

        expect(update).toMatchObject({
            streamActive: false,
            error: 'streamer exploded',
            aiRequestFinishedAt: expect.any(Number),
        })
        expect(streamError).toHaveBeenCalledWith('streamer exploded')
        expect(streamEnd).toHaveBeenCalledTimes(0)
        expect(debugErrSpy).toHaveBeenCalledWith('Streaming error (Anthropic): streamer exploded')
    })
})

describe('BaseProvider process failure path', () => {
    it('propagates account revocation into an already running graph', async () => {
        const scope = new AccountRequestScope({
            identityKey: 'verified',
            issuer: 'issuer/',
            subject: 'user',
            epoch: 1,
            personalOrganizationId: 'organization-1',
            tokenExpiresAt: Date.now() + 60_000,
        }, () => true)
        const context = vi.spyOn(AccountRequestContext, 'current').mockReturnValue(scope)
        const failure = vi.spyOn(StreamPublisher.prototype, 'error')
        const end = vi.spyOn(StreamPublisher.prototype, 'end')
        const entered = Promise.withResolvers<AbortSignal>()
        const provider = new TestProvider('ws1:thread1', {
            natsService: makeFakeNats().fake,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        ;(provider as any).app = {
            invoke: vi.fn(async (_state: ProviderState, options: { signal: AbortSignal }) => {
                entered.resolve(options.signal)

                return await new Promise<ProviderState>((_resolve, reject) => void options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
            }),
        }

        try {
            const running = provider.process({
                organizationId: 'organization-1',
                workspaceId: 'ws1',
                aiChatThreadId: 'thread1',
                aiModelMetaInfo: {
                    provider: 'Anthropic',
                    model: 'claude',
                    modelVersion: 'claude',
                },
                messages: [],
            })
            const signal = await entered.promise
            const denied = expect(running).rejects.toThrow('ACCOUNT_ADMISSION_DENIED')
            scope.cancel()
            await denied
            expect(signal.aborted).toBe(true)
            expect(signal.reason.message).toBe('ACCOUNT_ADMISSION_DENIED')
            expect(failure).not.toHaveBeenCalled()
            expect(end).not.toHaveBeenCalled()
        } finally {
            context.mockRestore()
            failure.mockRestore()
            end.mockRestore()
            scope.cancel()
        }
    })

    it('settles a direct user stop as cancellation without publishing a provider failure', async () => {
        const beginCancellation = vi.spyOn(StreamPublisher.prototype, 'beginMediaGenerationRequestCancellation')
        const cancelTranscript = vi.spyOn(StreamPublisher.prototype, 'cancelProseMirrorGenerationRequest')
            .mockResolvedValue(undefined)
        const completeRequest = vi.spyOn(StreamPublisher.prototype, 'mediaGenerationRequestComplete')
            .mockImplementation(() => undefined)
        const publishError = vi.spyOn(StreamPublisher.prototype, 'error')

        try {
            const provider = new TestProvider('ws1:thread1', {
                natsService: makeFakeNats().fake,
                usageReporter: {} as any,
                runImageRouter: vi.fn(),
                runVideoRouter: vi.fn(),
            } as BaseProviderDeps)
            let markInvocationStarted!: () => void
            const invocationStarted = new Promise<void>((resolve) => void (markInvocationStarted = resolve))
            ;(provider as any).app = {
                invoke: vi.fn(async (_state: ProviderState, options: { signal: AbortSignal }) => {
                    markInvocationStarted()

                    return await new Promise<ProviderState>((_resolve, reject) => void options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
                }),
            }

            const resultPromise = provider.process({
                organizationId: 'organization-1',
                workspaceId: 'ws1',
                aiChatThreadId: 'thread1',
                aiModelMetaInfo: {
                    provider: 'Anthropic',
                    model: 'claude',
                    modelVersion: 'claude',
                },
                messages: [],
                durableGenerationRequestId: 'request-1',
                generationRun: {
                    generationRequestId: 'request-1',
                    reasoningRunId: 'request-1:reasoning:0',
                    reasoningModelId: 'Anthropic:claude',
                    reasoningIndex: 0,
                    requestKind: 'single-media',
                },
            })
            await invocationStarted
            await provider.stop()
            const result = await resultPromise

            expect(result.error).toBeUndefined()
            expect(result.cancelledByUser).toBe(true)
            expect(beginCancellation).toHaveBeenCalledWith('request-1')
            expect(cancelTranscript).toHaveBeenCalledWith('request-1')
            expect(completeRequest).toHaveBeenCalledWith('request-1', {
                removeProjectedPendingNodes: true,
            })
            expect(publishError).not.toHaveBeenCalled()
        } finally {
            beginCancellation.mockRestore()
            cancelTranscript.mockRestore()
            completeRequest.mockRestore()
            publishError.mockRestore()
        }
    })

    it('inherits user-stop cancellation from an aborted parent request', async () => {
        const beginCancellation = vi.spyOn(StreamPublisher.prototype, 'beginMediaGenerationRequestCancellation')
        const completeRequest = vi.spyOn(StreamPublisher.prototype, 'mediaGenerationRequestComplete')
            .mockImplementation(() => undefined)
        const publishError = vi.spyOn(StreamPublisher.prototype, 'error')

        try {
            const provider = new TestProvider('ws1:thread1:request-1:reasoning:0', {
                natsService: makeFakeNats().fake,
                usageReporter: {} as any,
                runImageRouter: vi.fn(),
                runVideoRouter: vi.fn(),
            } as BaseProviderDeps)
            const parentAbortController = new AbortController()
            let markInvocationStarted!: () => void
            const invocationStarted = new Promise<void>((resolve) => void (markInvocationStarted = resolve))
            ;(provider as any).app = {
                invoke: vi.fn(async (_state: ProviderState, options: { signal: AbortSignal }) => {
                    markInvocationStarted()

                    return await new Promise<ProviderState>((_resolve, reject) => void options.signal.addEventListener('abort', () => reject(new Error('Abort')), { once: true }))
                }),
            }

            const resultPromise = provider.process({
                organizationId: 'organization-1',
                workspaceId: 'ws1',
                aiChatThreadId: 'thread1',
                aiModelMetaInfo: {
                    provider: 'Anthropic',
                    model: 'claude',
                    modelVersion: 'claude',
                },
                messages: [],
                abortSignal: parentAbortController.signal,
                durableGenerationRequestId: 'request-1',
                generationRun: {
                    generationRequestId: 'request-1',
                    reasoningRunId: 'request-1:reasoning:0',
                    reasoningModelId: 'Anthropic:claude',
                    reasoningIndex: 0,
                    requestKind: 'media-generation-matrix',
                },
            })
            await invocationStarted
            parentAbortController.abort(new Error('Stopped by user'))
            const result = await resultPromise

            expect(result.error).toBeUndefined()
            expect(result.cancelledByUser).toBe(true)
            expect(beginCancellation).toHaveBeenCalledWith('request-1')
            expect(completeRequest).not.toHaveBeenCalled()
            expect(publishError).not.toHaveBeenCalled()
        } finally {
            beginCancellation.mockRestore()
            completeRequest.mockRestore()
            publishError.mockRestore()
        }
    })

    it('calls media-request completion and drainage hooks when process-level graph execution fails', async () => {
        const completeKnownMediaGenerationRequests = vi.spyOn(
            StreamPublisher.prototype as any,
            'completeKnownMediaGenerationRequests',
        )
        const end = vi.spyOn(StreamPublisher.prototype as any, 'end')
        const drainPendingWrites = vi
            .spyOn(StreamPublisher.prototype as any, 'drainPendingWrites')
            .mockResolvedValue(undefined)
        const finishProseMirrorStream = vi
            .spyOn(StreamPublisher.prototype as any, 'finishProseMirrorStream')
            .mockResolvedValue(undefined)
        const error = vi.spyOn(StreamPublisher.prototype as any, 'error')

        try {
            const provider = new TestProvider('ws1:thread1', {
                natsService: { publish: vi.fn() } as any,
                storeWorkspaceImage: vi.fn(),
                storeWorkspaceVideo: vi.fn(),
                usageReporter: {} as any,
                runImageRouter: vi.fn(),
                runVideoRouter: vi.fn(),
            } as BaseProviderDeps)

            const result = await provider.process({
                organizationId: 'organization-1',
                workspaceId: 'ws1',
                aiChatThreadId: 'thread1',
                aiModelMetaInfo: {
                    provider: 'Anthropic',
                    model: 'claude',
                },
                messages: [{
                    role: 'user',
                    content: 'make it fail',
                }],
            } as any)

            expect(completeKnownMediaGenerationRequests).toHaveBeenCalledOnce()
            expect(end).toHaveBeenCalledOnce()
            expect(drainPendingWrites).toHaveBeenCalled()
            expect(finishProseMirrorStream).toHaveBeenCalledTimes(2)
            expect(error).toHaveBeenCalledWith('modelVersion is required')
            expect(result).toMatchObject({
                error: 'modelVersion is required',
                streamActive: false,
            })
        } finally {
            completeKnownMediaGenerationRequests.mockRestore()
            end.mockRestore()
            drainPendingWrites.mockRestore()
            finishProseMirrorStream.mockRestore()
            error.mockRestore()
        }
    })
})

describe('BaseProvider usage lifecycle', () => {
    it('authorizes each model round and does not deduplicate separate modalities or later rounds', async () => {
        const authorizeRequest = vi.fn(async () => ({
            authorized: true,
            authorizationId: 'second-authorization',
        }))
        const recordUsage = vi.fn(async (_record: ProviderUsageRecordRequest) => ({ recorded: true }))
        const completeRequest = vi.fn()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: new UsageReporter(),
            providerUsage: {
                enabled: true,
                authorizeRequest,
                recordUsage,
                completeRequest,
            },
        } as never)
        const state = createFanoutState({
            workflowId: 'first-workflow',
            requestAuthorizationId: 'first-authorization',
            eventMeta: {
                userId: 'user-1',
                organizationId: 'org-1',
            },
        })
        const first = await (provider as any).prepareUsageSettlement(state)
        await first.submit()
        await first({
            aiVendorRequestId: 'shared-provider-id',
            usage: {
                promptTokens: 1,
                completionTokens: 2,
            },
            imageUsage: {
                generatedCount: 1,
                size: 'auto',
                quality: 'auto',
            },
        })
        const second = await (provider as any).prepareUsageSettlement(state)
        await second.submit()
        await second({
            aiVendorRequestId: 'shared-provider-id',
            usage: {
                promptTokens: 3,
                completionTokens: 4,
            },
        })

        expect(authorizeRequest).toHaveBeenCalledOnce()
        expect(recordUsage).toHaveBeenCalledTimes(3)
        const records = recordUsage.mock.calls.map(([record]) => record)
        expect(new Set(records.map(record => record.providerRequestId)).size).toBe(3)
        expect(records[0].authorizationId).toBe('first-authorization')
        expect(records[1].authorizationId).toBe('first-authorization')
        expect(records[2].authorizationId).toBe('second-authorization')
        await provider.releaseUnusedUsageAuthorizations()
        expect(completeRequest).toHaveBeenCalledTimes(2)
        expect(completeRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({
            authorizationId: 'first-authorization',
            providerRequestIds: [records[0].providerRequestId, records[1].providerRequestId],
        }))
        expect(completeRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({
            authorizationId: 'second-authorization',
            providerRequestIds: [records[2].providerRequestId],
        }))
    })

    it('completes a preflight authorization if its child never starts', async () => {
        const completeRequest = vi.fn()
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: new UsageReporter(),
            providerUsage: {
                enabled: true,
                completeRequest,
                authorizeRequest: vi.fn(async () => ({
                    authorized: true,
                    authorizationId: 'unused',
                })),
            },
        } as never)
        await (provider as any).authorizeProviderRequest(createFanoutState({
            eventMeta: {
                userId: 'user-1',
                organizationId: 'org-1',
            },
        }))
        await provider.releaseUnusedUsageAuthorizations()
        await provider.releaseUnusedUsageAuthorizations()
        expect(completeRequest).toHaveBeenCalledOnce()
        expect(completeRequest).toHaveBeenCalledWith(expect.objectContaining({
            authorizationId: 'unused',
            providerRequestIds: [],
        }))
    })

    it.each([400, 429])('closes an unbilled HTTP %s rejection with zero usage and no retry', async status => {
        const completeRequest = vi.fn()
        const recordUsage = vi.fn(async (_record: ProviderUsageRecordRequest) => ({ recorded: true }))
        const provider = new TestProvider('ws-1:thread-1', {
            natsService: makeFakeNats().fake,
            usageReporter: new UsageReporter(),
            providerUsage: {
                enabled: true,
                completeRequest,
                recordUsage,
            },
        } as never)
        const settlement = await (provider as any).prepareUsageSettlement(createFanoutState({
            workflowId: 'workflow',
            requestAuthorizationId: 'authorization',
        }))
        const attempt = vi.fn(async () => {
            const error = new Error('rejected') as Error & { status: number }
            error.status = status

            throw error
        })
        await expect((provider as any).retryTransport('request', attempt, settlement)).rejects.toThrow('rejected')
        await provider.releaseUnusedUsageAuthorizations()
        expect(attempt).toHaveBeenCalledOnce()
        expect(recordUsage).toHaveBeenCalledOnce()
        expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({
            authorizationId: 'authorization',
            usage: expect.objectContaining({
                promptTokens: 0,
                completionTokens: 0,
            }),
        }))
        expect(completeRequest).toHaveBeenCalledOnce()
        expect(completeRequest).toHaveBeenCalledWith(expect.objectContaining({
            authorizationId: 'authorization',
            providerRequestIds: [recordUsage.mock.calls[0]![0].providerRequestId],
        }))
        expect(completeRequest.mock.invocationCallOrder[0]).toBeGreaterThan(recordUsage.mock.invocationCallOrder[0])
    })

    it('retains measured usage when the workflow fails after the provider call', async () => {
        const measureTextUsage = vi.fn()
        const measureImageUsage = vi.fn()
        const measureVideoUsage = vi.fn()
        const provider = new TestProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {
                measureTextUsage,
                measureImageUsage,
                measureVideoUsage,
            },
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)

        await (provider as any).calculateUsage({
            workspaceId: 'ws1',
            aiChatThreadId: 'thread1',
            instanceKey: 'ws1:thread1',
            provider: 'Anthropic',
            modelVersion: 'claude-sonnet-4-6',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude-sonnet-4-6',
            },
            temperature: 0.7,
            streamActive: false,
            aiRequestReceivedAt: 10,
            error: 'provider failed',
            usage: { promptTokens: 4 },
            eventMeta: {},
        } as any)

        expect(measureTextUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { promptTokens: 4 } }))
        expect(measureImageUsage).not.toHaveBeenCalled()
        expect(measureVideoUsage).not.toHaveBeenCalled()
    })

    it('reports token, image, and video usage with generated metadata', async () => {
        const measureTextUsage = vi.fn()
        const measureImageUsage = vi.fn()
        const measureVideoUsage = vi.fn()
        const provider = new TestProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {
                measureTextUsage,
                measureImageUsage,
                measureVideoUsage,
            },
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)

        await (provider as any).calculateUsage({
            workspaceId: 'ws1',
            aiChatThreadId: 'thread1',
            instanceKey: 'ws1:thread1',
            provider: 'Anthropic',
            modelVersion: 'claude-sonnet-4.6',
            aiModelMetaInfo: {
                provider: 'Anthropic',
                model: 'claude-sonnet-4.6',
                modelVersion: 'claude-sonnet-4.6',
            },
            videoModelMetaInfo: {
                provider: 'Google',
                model: 'veo-3.1-generate-preview',
                modelVersion: 'veo-3.1-generate-preview',
            },
            temperature: 0.7,
            streamActive: false,
            aiRequestReceivedAt: 10,
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
            imageUsage: {
                size: '1024x1024',
                quality: 'high',
            },
            videoUsage: {
                durationSeconds: 8,
                resolution: '720p',
                aspectRatio: '16:9',
                totalTokens: 456,
                completionTokens: 123,
            },
            eventMeta: { requestId: 'req-1' },
        } as any)

        expect(measureTextUsage).toHaveBeenCalledOnce()
        expect(measureImageUsage).toHaveBeenCalledOnce()
        expect(measureVideoUsage).toHaveBeenCalledOnce()
    })

    it('finishes prose-mirror stream during cleanup', async () => {
        const finishProseMirrorStream = vi.fn().mockResolvedValue(undefined)
        const provider = new TestProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            storeWorkspaceImage: vi.fn(),
            storeWorkspaceVideo: vi.fn(),
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        ;(provider as any).streamPublisher = {
            completeKnownMediaGenerationRequests: vi.fn(),
            drainPendingWrites: vi.fn().mockResolvedValue(undefined),
            finishProseMirrorStream,
        } as StreamPublisher

        const result = await (provider as any).cleanup({} as any)

        expect((provider as any).streamPublisher.completeKnownMediaGenerationRequests).toHaveBeenCalledOnce()
        expect((provider as any).streamPublisher.drainPendingWrites).toHaveBeenCalledOnce()
        expect(finishProseMirrorStream).toHaveBeenCalledOnce()
        expect(result).toEqual({})
    })

    it('leaves durable request settlement to the reasoning owner when a nested image provider cleans up', async () => {
        const failUnfinishedRuns = vi.spyOn(MediaGenerationRequestService.prototype, 'failUnfinishedRuns')
            .mockResolvedValue(undefined)
        const completeKnownMediaGenerationRequests = vi.fn()
        const provider = new TestProvider('ws1:thread1:image-run-1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        ;(provider as any).streamPublisher = {
            completeKnownMediaGenerationRequests,
            drainPendingWrites: vi.fn().mockResolvedValue(undefined),
            finishProseMirrorStream: vi.fn().mockResolvedValue(undefined),
        } as StreamPublisher

        await (provider as any).cleanup({
            workspaceId: 'ws1',
            durableGenerationRequestId: 'request-1',
            enableImageGeneration: true,
            enableVideoGeneration: false,
            generationRun: {
                requestKind: 'single-media',
                generationRequestId: 'request-1',
                mediaRunId: 'image-run-1',
            },
        } as ProviderState)

        expect(failUnfinishedRuns).not.toHaveBeenCalled()
        expect(completeKnownMediaGenerationRequests).not.toHaveBeenCalled()
        failUnfinishedRuns.mockRestore()
    })

    it('terminally settles unfinished durable runs from the owning reasoning workflow', async () => {
        const failUnfinishedRuns = vi.spyOn(MediaGenerationRequestService.prototype, 'failUnfinishedRuns')
            .mockResolvedValue(undefined)
        const completeKnownMediaGenerationRequests = vi.fn()
        const provider = new TestProvider('ws1:thread1', {
            natsService: { publish: vi.fn() } as any,
            usageReporter: {} as any,
            runImageRouter: vi.fn(),
            runVideoRouter: vi.fn(),
        } as BaseProviderDeps)
        ;(provider as any).streamPublisher = {
            completeKnownMediaGenerationRequests,
            drainPendingWrites: vi.fn().mockResolvedValue(undefined),
            finishProseMirrorStream: vi.fn().mockResolvedValue(undefined),
        } as StreamPublisher

        await (provider as any).cleanup({
            workspaceId: 'ws1',
            durableGenerationRequestId: 'request-1',
            enableImageGeneration: false,
            enableVideoGeneration: false,
            generationRun: {
                requestKind: 'single-media',
                generationRequestId: 'request-1',
            },
        } as ProviderState)

        expect(failUnfinishedRuns).toHaveBeenCalledWith({
            generationRequestId: 'request-1',
            workspaceId: 'ws1',
        })
        expect(completeKnownMediaGenerationRequests).toHaveBeenCalledOnce()
        failUnfinishedRuns.mockRestore()
    })
})
import { AccountRequestContext } from '../../services/account-request-context.ts'
