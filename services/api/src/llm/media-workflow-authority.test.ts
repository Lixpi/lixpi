import { createHash } from 'node:crypto'
import {
    type MediaWorkflowData,
} from '@lixpi/agent-runtime/media/contract'
import {
    MEDIA_TRANSFER_CHUNK_BYTES,
    MEDIA_TRANSFER_MAX_BYTES,
} from '@lixpi/agent-runtime/media/publishing'
import {
    type MediaBranchLineagePlan,
    type MediaReferenceBinding,
    type MediaGenerationRunMeta,
} from '@lixpi/constants'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    afterEach,
    beforeEach,
    expect,
    it,
    vi,
} from 'vitest'
import { MediaWorkflowAuthority } from './media-workflow-authority.ts'

const mocks = vi.hoisted(() => ({
    access: vi.fn(),
    model: vi.fn(),
    outputRuns: vi.fn(),
    request: vi.fn(),
    requestFence: vi.fn(),
    verification: vi.fn(),
    workspaceContext: vi.fn(),
    capabilityState: vi.fn(),
    publicationScope: vi.fn(),
    publish: vi.fn(),
    vlm: vi.fn(),
}))

vi.mock('../services/account-request-context.ts', () => ({ AccountRequestContext: {
    assertActive: () => {},
    prepareCleanup: callback => callback,
} }))
vi.mock('../services/workspace-tree.ts', () => ({ workspaceAccessResolver: () => ({ resolve: mocks.access }) }))
vi.mock('../services/media-generation-request-service.ts', () => ({ MediaGenerationRequestService: class {
    requireProviderVerification = mocks.verification
} }))
vi.mock('../services/generated-asset-storage.ts', () => ({
    ensurePendingGeneratedAssets: vi.fn(),
    resolveInheritedGenerationSeed: vi.fn(),
    settleGeneratedAssetComposition: vi.fn(),
}))
vi.mock('../capability-system/capability-runtime.ts', () => ({ getCapabilityDispatcher: () => ({}) }))
vi.mock('../capability-system/capability-model-tool-executor.ts', () => ({
    CapabilityModelToolExecutor: class {
        constructor(state: unknown) { mocks.capabilityState(state) }
        async execute() { return { result: { completed: true } } }
    },
    shouldExposeCapabilityModelTools: () => true,
}))
vi.mock('../capability-system/capability-state-resolver.ts', () => ({
    resolveCapabilitiesForState: vi.fn(),
    executeRequiredCapabilitiesForState: vi.fn(),
}))
vi.mock('../capability-system/capability-output-finalizer.ts', () => ({
    finalizePendingCapabilityOutputsForState: vi.fn(),
    discardPendingCapabilityOutputsForState: vi.fn(),
}))
vi.mock('../models/ai-model.ts', () => ({ default: { getAiModel: mocks.model } }))
vi.mock('../models/media-generation-request.ts', () => ({
    default: { get: mocks.request },
    buildMediaGenerationPublicationFence: mocks.requestFence,
}))
vi.mock('./graph/workspace-context-resolver.ts', () => ({ resolveWorkspaceContext: mocks.workspaceContext }))
vi.mock('./lineage/capability-output-media-runs.ts', () => ({
    resolveCapabilityOutputMediaRuns: mocks.outputRuns,
    resolveDurableMediaRuns: () => undefined,
}))
vi.mock('./media-publishing-authority.ts', () => ({ MediaPublishingAuthority: class {
    constructor(_nats: unknown, scope: unknown) { mocks.publicationScope(scope) }
    projection = () => ({})
    apply = mocks.publish
} }))
vi.mock('./structured-vlm/structured-vlm-client.ts', () => ({ callStructuredVlm: mocks.vlm }))

const model = {
    provider: 'OpenAI',
    model: 'reasoning',
    modelVersion: 'approved-model-version',
    maxCompletionSize: 4096,
    contextWindow: 16_384,
    inferenceCapabilities: {
        thinkingMode: 'none',
        requiresAutoToolChoiceWithThinking: false,
        supportsTemperature: true,
        supportsSystemPrompt: true,
        requiresClosedJsonSchema: false,
        supportedInputKinds: ['image'],
    },
} as const

const fixture = (extra: Partial<MediaWorkflowData> = {}, nats: Partial<NatsService> = {}) => {
    const accepted: MediaWorkflowData = {
        organizationId: 'organization',
        workspaceId: 'workspace',
        aiChatThreadId: 'thread',
        durableGenerationRequestId: 'request',
        eventMeta: { generationRequestId: 'request' },
        promptReferenceAssetIds: ['admitted-asset'],
        aiReasoningModels: ['OpenAI:reasoning'],
        aiImageModels: ['OpenAI:image'],
        aiModelMetaInfo: {
            ...model,
            inferenceCapabilities: {
                ...model.inferenceCapabilities,
                supportedInputKinds: ['image'],
            },
        },
        ...extra,
    }
    const signal = new AbortController().signal

    return new MediaWorkflowAuthority(nats as NatsService, {
        accepted,
        userId: 'accepted-user',
        inference: {
            signal,
            authority: {
                key: 'request',
                customerId: 'accepted-account',
            },
        },
    })
}

beforeEach(() => {
    vi.resetAllMocks()
    mocks.access.mockResolvedValue({
        status: 'granted',
        grant: { accessLevel: 'editor' },
        workspace: { organizationId: 'organization' },
    })
})
afterEach(() => vi.unstubAllEnvs())

it('rejects a forged object reference before the application resolver can echo it into grants', async () => {
    const authority = fixture()
    const content = [{
        type: 'input_image',
        image_url: 'nats-obj://foreign/secret',
    }]

    await expect(authority.apply({
        operation: 'media-state',
        phase: 'workspace-context',
        streamId: 'stream',
        state: { messages: [{
            role: 'user',
            content,
        }] },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.workspaceContext).not.toHaveBeenCalled()
    await expect(authority.apply({
        operation: 'media-resolve-images',
        content,
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')

    await expect(authority.apply({
        operation: 'media-output-runs',
        assetIds: ['admitted-asset', 'foreign-asset'],
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.outputRuns).not.toHaveBeenCalled()
})

it('pins application identity and model controls and rejects an invented Capability handle', async () => {
    const authority = fixture({ capabilityInvocationDepth: 2 })
    const tool = {
        callId: 'call',
        name: 'run_capability',
        arguments: {},
    }
    const state = {
        workspaceId: 'foreign-workspace',
        aiChatThreadId: 'foreign-thread',
        eventMeta: {
            userId: 'foreign-user',
            organizationId: 'foreign-org',
        },
        provider: 'Google' as const,
        modelVersion: 'forged-model-version',
        maxCompletionSize: 123456,
        capabilityInvocationDepth: 0,
    }
    await authority.apply({
        operation: 'media-capability-tool',
        tool,
        state,
    })
    expect(mocks.capabilityState).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'workspace',
        aiChatThreadId: 'thread',
        eventMeta: expect.objectContaining({
            userId: 'accepted-user',
            organizationId: 'organization',
        }),
        provider: 'OpenAI',
        modelVersion: 'approved-model-version',
        maxCompletionSize: 4096,
        capabilityInvocationDepth: 2,
    }))
    await expect(authority.apply({
        operation: 'media-capability-tool',
        tool,
        state: {
            ...state,
            mediaCapability: {
                handle: 'invented',
                toolDefinitions: [],
                requiredOnlyOutputIds: [],
            },
        },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.capabilityState).toHaveBeenCalledOnce()
})

it('rejects an unselected model and assigning a selected image model to the reasoning axis', async () => {
    const authority = fixture()
    await expect(authority.apply({
        operation: 'media-model',
        modelId: 'OpenAI:unselected',
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.model).not.toHaveBeenCalled()
    await expect(authority.apply({
        operation: 'media-plan-lineage',
        plan: {
            generationRequestId: 'request',
            reasoningModelIds: ['OpenAI:image'],
        },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
})

it('binds branch analysis to the provider and capabilities of the accepted reasoning profile', async () => {
    const authority = fixture()
    const input = {
        provider: 'OpenAI' as const,
        modelVersion: 'approved-model-version',
        inferenceCapabilities: {
            ...model.inferenceCapabilities,
            supportsSystemPrompt: false,
            supportedInputKinds: [],
        },
        maxTokens: 123456,
        maxOutputTokensCeiling: 123456,
        systemPrompt: 'Resolve the reference branch.',
        userMessages: [{
            role: 'user',
            content: 'Select the source.',
        }],
        schema: {
            name: 'branch',
            description: 'Branch selection',
            schema: { type: 'object' },
        },
    }
    await expect(authority.apply({
        operation: 'media-branch-vlm',
        input: {
            ...input,
            provider: 'Google',
        },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    await expect(authority.apply({
        operation: 'media-branch-vlm',
        input: {
            ...input,
            modelVersion: 'unadmitted-model-version',
        },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.vlm).not.toHaveBeenCalled()

    await authority.apply({
        operation: 'media-branch-vlm',
        input,
    })
    expect(mocks.vlm).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'OpenAI',
        maxTokens: 4096,
        maxOutputTokensCeiling: 4096,
        inferenceCapabilities: expect.objectContaining({ supportsSystemPrompt: true }),
        usageIdentity: {
            userId: 'accepted-user',
            organizationId: 'organization',
            workspaceId: 'workspace',
        },
    }))
})

it('rejects changing a planned run assignment or claiming a foreign request', async () => {
    const authority = fixture()
    const input = {
        generationRequestId: 'request',
        reasoningModelIds: ['OpenAI:reasoning' as const],
        imageModelIds: ['OpenAI:image' as const],
    }
    await expect(authority.apply({
        operation: 'media-plan-lineage',
        plan: {
            ...input,
            generationRequestId: 'foreign-request',
        },
    }))
        .rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    const plan = await authority.apply({
        operation: 'media-plan-lineage',
        plan: input,
    }) as MediaBranchLineagePlan
    const assignment = plan.runAssignments.find(item => item.mediaModelId === 'OpenAI:image')!
    const checkRun = mocks.publicationScope.mock.calls[0][0].assertRun as (run: MediaGenerationRunMeta) => void
    const run: MediaGenerationRunMeta = {
        generationRequestId: 'request',
        reasoningRunId: 'request:reasoning:0',
        reasoningIndex: 0,
        reasoningModelId: 'OpenAI:reasoning',
        mediaRunId: assignment.mediaRunId,
        mediaType: 'image',
        mediaModelId: 'OpenAI:image',
        lineageAssignment: assignment,
    }
    expect(() => checkRun(run)).not.toThrow()
    expect(() => checkRun({
        ...run,
        lineageAssignment: {
            ...assignment,
            branchId: 'foreign-branch',
        },
    })).toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
})

it('provides only accepted BytePlus subjects for the configured account and active verification', async () => {
    vi.stubEnv('BYTEPLUS_ACCOUNT_SCOPE', 'verified-account')
    const binding = (assetId: string, account: string, expiresAt: number): MediaReferenceBinding => ({
        bindingId: assetId,
        assetId,
        assetRevision: 1,
        mediaKind: 'image',
        alias: 'REFERENCE_1',
        displayNameSnapshot: assetId,
        forbiddenNameVariants: [],
        semanticDescriptor: 'Subject',
        depictionMedium: 'photograph',
        subjectIdentity: {
            classification: 'self',
            source: 'user-attestation',
            providerVerifications: [{
                provider: 'BytePlus',
                providerAccountScope: account,
                strategy: 'provider-hosted-session',
                subjectHandle: `handle-${assetId}`,
                status: 'valid',
                verifiedAt: 1,
                expiresAt,
                derivativeReuse: 'same-provider-account',
                policyProfileVersion: 'policy',
            }],
        },
    })
    const intent = {
        intentVersion: 'media-provider-safe-intent-v1' as const,
        originalSegments: [],
        safePrompt: 'Subject',
        forbiddenNameVariants: [],
        promptFingerprint: 'prompt',
        bindings: [
            binding('accepted', 'verified-account', Date.now() + 60_000),
            binding('expired', 'verified-account', 1),
            binding('other-account', 'different-account', Date.now() + 60_000),
        ],
    }
    await expect(fixture({ providerSafeMediaIntent: intent }).apply({ operation: 'media-byteplus-subjects' }))
        .rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    const authority = fixture({
        providerSafeMediaIntent: intent,
        aiVideoModels: ['BytePlus:video'],
    })
    await expect(authority.apply({ operation: 'media-byteplus-subjects' })).resolves.toEqual({
        assetUris: ['asset://handle-accepted'],
        missingAssetIds: ['expired', 'other-account'],
    })
    await expect(authority.apply({
        operation: 'media-byteplus-subjects',
        pauseIfMissing: true,
        run: {
            generationRequestId: 'foreign-request',
            reasoningIndex: 0,
            mediaModelId: 'BytePlus:video',
        },
    })).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.verification).not.toHaveBeenCalled()
})

it('rechecks workspace access and catches durable cancellation before an output commit', async () => {
    const authority = fixture()
    const checkOutput = mocks.publicationScope.mock.calls[0][0].assertCurrent as () => Promise<unknown>
    const request = {
        generationRequestId: 'request',
        workspaceId: 'workspace',
        organizationId: 'organization',
        conversationAssetId: 'thread',
    }
    const fence = {
        type: 'check',
        key: {
            generationRequestId: 'request',
            workspaceId: 'workspace',
        },
    }
    mocks.requestFence.mockReturnValue(fence)
    mocks.request.mockResolvedValueOnce({
        ...request,
        status: 'running',
    })
    await expect(checkOutput()).resolves.toEqual(fence)
    expect(mocks.requestFence).toHaveBeenCalledWith({
        ...request,
        status: 'running',
    })

    mocks.request.mockResolvedValue({
        ...request,
        status: 'cancelled',
    })
    await expect(checkOutput()).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(mocks.request).toHaveBeenCalledWith({
        generationRequestId: 'request',
        workspaceId: 'workspace',
    })

    mocks.access.mockResolvedValueOnce({ status: 'denied' })
    await expect(authority.assertCurrent()).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
})

it('streams only the captured clip through exact, nonreplayable offsets and validates its digest', async () => {
    const source = 'nats-obj://accepted/clip'
    const bytes = new Uint8Array(MEDIA_TRANSFER_CHUNK_BYTES + 7).fill(13)
    const getObjectInfo = vi.fn(async () => ({
        deleted: false,
        size: bytes.length,
        digest: `SHA-256=${createHash('sha256').update(bytes).digest('base64url')}`,
    }))
    const getObjectStream = vi.fn(async () => new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes.subarray(0, 250_000))
            controller.enqueue(bytes.subarray(250_000))
            controller.close()
        },
    }))
    const authority = fixture({ videoSourceForExtension: source }, {
        getObjectInfo,
        getObjectStream,
    } as unknown as Partial<NatsService>)

    await expect(authority.apply({
        operation: 'media-read-extension',
        reference: 'nats-obj://foreign/clip',
    }))
        .rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(getObjectInfo).not.toHaveBeenCalled()
    const transfer = await authority.apply({
        operation: 'media-read-extension',
        reference: source,
    }) as {
        transferId: string
        byteLength: number
    }
    expect(transfer.byteLength).toBe(bytes.length)

    const part = async (offset: number): Promise<string> => await authority.apply({
        operation: 'media-read-extension-part',
        transferId: transfer.transferId,
        offset,
    }) as string
    await expect(part(1)).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    const first = Buffer.from(await part(0), 'base64')
    await expect(part(0)).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    const last = Buffer.from(await part(MEDIA_TRANSFER_CHUNK_BYTES), 'base64')
    expect(first.length).toBe(MEDIA_TRANSFER_CHUNK_BYTES)
    expect(last.length).toBe(bytes.length - MEDIA_TRANSFER_CHUNK_BYTES)
    expect(Buffer.concat([first, last]).equals(bytes)).toBe(true)
    await expect(part(bytes.length)).rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')

    getObjectInfo.mockResolvedValueOnce({
        deleted: false,
        size: MEDIA_TRANSFER_MAX_BYTES + 1,
        digest: 'SHA-256=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await expect(authority.apply({
        operation: 'media-read-extension',
        reference: source,
    }))
        .rejects.toThrow('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
    expect(getObjectStream).toHaveBeenCalledOnce()
})

it('sends video transfer parts through the workflow publication authority', async () => {
    const authority = fixture()
    const open = {
        operation: 'media-video-transfer-open',
        outputId: 'output',
        lengths: { video: 1 },
    } as const
    const chunk = {
        operation: 'media-video-transfer-chunk',
        outputId: 'output',
        part: 'video',
        offset: 0,
        data: 'AA==',
    } as const
    await authority.apply(open)
    await authority.apply(chunk)
    expect(mocks.publish).toHaveBeenNthCalledWith(1, open)
    expect(mocks.publish).toHaveBeenNthCalledWith(2, chunk)
})
