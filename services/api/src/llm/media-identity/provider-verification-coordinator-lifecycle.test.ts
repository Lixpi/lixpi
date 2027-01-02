import { createHash } from 'node:crypto'

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
    type Asset,
    type MediaGenerationRequest,
    type MediaReferenceBinding,
    type ProviderIdentityVerification,
} from '@lixpi/constants'

const mocks = vi.hoisted(() => ({
    getAuthorized: vi.fn(),
    getAsset: vi.fn(),
    canEditAssetMetadata: vi.fn(),
    account: vi.fn(),
    dispatch: vi.fn(),
    transition: vi.fn(),
    addProviderVerification: vi.fn(),
    appendEvent: vi.fn(),
    updateOperationNode: vi.fn(),
}))

vi.mock('../../models/media-generation-request.ts', () => ({
    default: {
        getAuthorized: mocks.getAuthorized,
        transition: mocks.transition,
    },
}))

vi.mock('../../models/asset.ts', () => ({
    default: { get: mocks.getAsset },
    canEditAssetMetadata: mocks.canEditAssetMetadata,
}))

vi.mock('../../services/account-request-context.ts', () => ({
    AccountRequestContext: { current: mocks.account },
}))

vi.mock('../agent/runner-inference-dispatch.ts', () => ({
    dispatchRunnerInference: mocks.dispatch,
}))

vi.mock('../../services/asset-subject-identity-service.ts', () => ({
    default: class {
        addProviderVerification = mocks.addProviderVerification
    },
}))

vi.mock('../../services/media-generation-request-event-log.ts', () => ({
    MediaGenerationRequestEventLog: class {
        static fromSingleton(): { append: typeof mocks.appendEvent } {
            return { append: mocks.appendEvent }
        }
    },
}))

vi.mock('../../services/media-generation-operation-projection.ts', () => ({
    updateMediaGenerationOperationNode: mocks.updateOperationNode,
}))

import {
    createProviderVerificationState,
    ProviderVerificationCoordinator,
    verifyProviderVerificationState,
} from './provider-verification-coordinator.ts'

const NOW = 1_800_000_000_000
const RESULT_TOKEN = 'provider-session-token'
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const IDENTITY_KEY = 'issuer:subject'
const RUNNER_CUSTOMER_ID = hash(IDENTITY_KEY)

const binding = (
    assetId: string,
    providerVerifications: ProviderIdentityVerification[] = [],
): MediaReferenceBinding => ({
    assetId,
    assetRevision: 3,
    mediaKind: 'image',
    alias: assetId === 'asset-1' ? 'REFERENCE_1' : 'REFERENCE_2',
    displayNameSnapshot: `Display ${assetId}`,
    forbiddenNameVariants: [`display ${assetId}`],
    semanticDescriptor: 'portrait reference',
    depictionMedium: 'photograph',
    subjectIdentity: {
        classification: 'self',
        source: 'user-attestation',
        identityGroupId: `subject-${assetId}`,
        currentAttestationId: `attestation-${assetId}`,
        providerVerifications,
    },
})

const request = (requiredVerificationAssetIds = ['asset-1']): MediaGenerationRequest => ({
    generationRequestId: 'request-1',
    workspaceId: 'workspace-1',
    placementCanvasId: 'canvas-1',
    organizationId: 'organization-1',
    userId: 'user-1',
    conversationAssetId: 'conversation-1',
    status: 'action-required',
    checkpointBlobHash: 'a'.repeat(64),
    checkpointSchemaVersion: 'media-generation-checkpoint-v1',
    bindings: requiredVerificationAssetIds.map(assetId => binding(assetId)),
    unresolvedBindings: [],
    resolvedReferences: [],
    runs: [{
        generationRun: 0,
        reasoningModelId: 'Anthropic:claude',
        reasoningIndex: 0,
        provider: 'BytePlus',
        modelId: 'BytePlus:seedance',
        status: 'awaiting-provider-verification',
        operationNodeId: 'operation-1',
        requiredVerificationAssetIds,
    }],
    verificationSessions: [{
        sessionId: 'session-1',
        requestedByUserId: 'user-1',
        generationRun: 0,
        provider: 'BytePlus',
        assetId: 'asset-1',
        providerAccountScope: 'account-1',
        status: 'pending',
        stateNonceHash: hash('nonce-1'),
        providerSessionTokenHash: hash(RESULT_TOKEN),
        expiresAt: NOW + 60_000,
        createdAt: NOW - 1_000,
    }],
    plannedCanvasNodeIds: ['operation-1'],
    revision: 3,
    createdAt: NOW - 10_000,
    updatedAt: NOW - 1_000,
    statusUpdatedAt: NOW - 1_000,
})

const stateToken = (): string =>
    createProviderVerificationState({
        sessionId: 'session-1',
        generationRequestId: 'request-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        runnerCustomerId: RUNNER_CUSTOMER_ID,
        provider: 'BytePlus',
        assetId: 'asset-1',
        assetRevision: 3,
        nonce: 'nonce-1',
        expiresAt: NOW + 60_000,
    })

const updatedAsset = (verification: ProviderIdentityVerification): Asset => ({
    assetId: 'asset-1',
    organizationId: 'organization-1',
    title: 'Display asset-1',
    scope: 'workspace',
    scopeOwnerId: 'workspace-1',
    originWorkspaceId: 'workspace-1',
    ownerUserId: 'user-1',
    media: {
        kind: 'image',
        originalName: 'portrait.png',
        sourceMimeType: 'image/png',
        modelSafe: true,
        renditions: {},
    },
    depictionMedium: 'photograph',
    subjectIdentity: {
        classification: 'self',
        source: 'user-attestation',
        identityGroupId: 'subject-asset-1',
        currentAttestationId: 'attestation-asset-1',
        providerVerifications: [verification],
    },
    documents: {},
    states: {
        lifecycle: 'active',
        media: 'ready',
        conversation: 'none',
        provenance: 'none',
    },
    referenceCount: 1,
    revision: 4,
    createdAt: NOW - 10_000,
    updatedAt: NOW,
})

describe('ProviderVerificationCoordinator lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(Date, 'now').mockReturnValue(NOW)
        vi.stubEnv('PROVIDER_VERIFICATION_STATE_SECRET', 'a-secure-test-secret-with-at-least-32-bytes')
        vi.stubEnv('BYTEPLUS_ACCOUNT_SCOPE', 'account-1')
        vi.stubEnv('API_PUBLIC_URL', 'https://api.example')
        mocks.transition.mockResolvedValue(undefined)
        mocks.appendEvent.mockResolvedValue(undefined)
        mocks.updateOperationNode.mockResolvedValue(undefined)
        mocks.account.mockReturnValue(undefined)
        mocks.getAsset.mockResolvedValue({
            revision: 3,
            subjectIdentity: binding('asset-1').subjectIdentity,
        })
        mocks.canEditAssetMetadata.mockResolvedValue(true)
        mocks.dispatch.mockResolvedValue({
            operation: 'provider-verification-exchange',
            value: {
                status: 'completed',
                subjectHandle: 'provider-subject-handle',
                expiresAt: 1_900_000_000,
            },
        })
        mocks.addProviderVerification.mockImplementation(async ({ verification }) => updatedAsset(verification))
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        vi.restoreAllMocks()
    })

    it('signs the verified runner customer into the callback and persists only the provider token hash', async () => {
        const accountSignal = new AbortController().signal
        mocks.account.mockReturnValue({
            account: {
                subject: 'user-1',
                identityKey: IDENTITY_KEY,
            },
            assertActive: vi.fn(),
            signal: accountSignal,
        })
        mocks.getAuthorized.mockResolvedValue(request())
        mocks.dispatch.mockResolvedValue({
            operation: 'provider-verification-start',
            value: {
                status: 'completed',
                verificationUrl: 'https://verification.example/session',
                providerSessionToken: RESULT_TOKEN,
            },
        })

        const started = await new ProviderVerificationCoordinator().start({
            generationRequestId: 'request-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
            requestRevision: 3,
            generationRun: 0,
            assetId: 'asset-1',
            requester: { userId: 'user-1' } as any,
        })

        const [manifest, scope] = mocks.dispatch.mock.calls[0]
        expect(scope.authority.customerId).toBe(RUNNER_CUSTOMER_ID)
        expect(manifest).toMatchObject({
            kind: 'inference',
            route: 'provider-verification-byteplus',
            request: { operation: 'provider-verification-start' },
        })
        const callback = new URL(manifest.request.input.callbackUrl)
        expect(callback.origin).toBe('https://api.example')
        const state = verifyProviderVerificationState(callback.searchParams.get('state')!)
        expect(state).toMatchObject({
            runnerCustomerId: RUNNER_CUSTOMER_ID,
            userId: 'user-1',
            generationRequestId: 'request-1',
            assetRevision: 3,
        })
        expect(mocks.transition.mock.calls[0][0].request.verificationSessions.at(-1)).toMatchObject({
            sessionId: state.sessionId,
            providerSessionTokenHash: hash(RESULT_TOKEN),
        })
        expect(JSON.stringify(mocks.transition.mock.calls)).not.toContain(RESULT_TOKEN)
        expect(started.verificationUrl).toBe('https://verification.example/session')
    })

    it('stores only the scoped provider handle and resumes the same request after the last verification', async () => {
        mocks.getAuthorized.mockResolvedValue(request())

        const completed = await new ProviderVerificationCoordinator().complete({
            stateToken: stateToken(),
            resultToken: RESULT_TOKEN,
            userId: 'user-1',
            requester: { userId: 'user-1' } as any,
        })

        expect(completed).toMatchObject({
            generationRequestId: 'request-1',
            status: 'submitted',
            revision: 4,
            runs: [{ status: 'pending' }],
            verificationSessions: [{
                status: 'consumed',
                consumedAt: NOW,
            }],
        })
        expect(mocks.addProviderVerification).toHaveBeenCalledWith(expect.objectContaining({
            verification: expect.objectContaining({
                subjectHandle: 'provider-subject-handle',
                providerAccountScope: 'account-1',
                expiresAt: 1_900_000_000_000,
            }),
        }))
        expect(JSON.stringify(mocks.addProviderVerification.mock.calls[0])).not.toContain(RESULT_TOKEN)
        expect(mocks.dispatch).toHaveBeenCalledWith(
            {
                kind: 'inference',
                route: 'provider-verification-byteplus',
                request: {
                    operation: 'provider-verification-exchange',
                    input: { resultToken: RESULT_TOKEN },
                },
            },
            expect.objectContaining({
                authority: {
                    key: expect.any(String),
                    customerId: RUNNER_CUSTOMER_ID,
                },
            }),
            expect.objectContaining({ assertCurrent: expect.any(Function) }),
        )
        expect(mocks.updateOperationNode).toHaveBeenCalledWith(expect.objectContaining({
            status: 'in-progress',
            clearAction: true,
        }))
    })

    it('keeps the same run action-required until every required Asset is verified', async () => {
        mocks.getAuthorized.mockResolvedValue(request(['asset-1', 'asset-2']))

        const completed = await new ProviderVerificationCoordinator().complete({
            stateToken: stateToken(),
            resultToken: RESULT_TOKEN,
            userId: 'user-1',
            requester: { userId: 'user-1' } as any,
        })

        expect(completed).toMatchObject({
            generationRequestId: 'request-1',
            status: 'action-required',
            runs: [{
                status: 'awaiting-provider-verification',
                requiredVerificationAssetIds: ['asset-2'],
            }],
        })
        expect(mocks.updateOperationNode).toHaveBeenCalledWith(expect.objectContaining({
            status: 'action-required',
            verificationAssetId: 'asset-2',
        }))
    })

    it('rejects consumed-session callback replay before exchanging the result token', async () => {
        const replayed = request()
        replayed.verificationSessions = replayed.verificationSessions?.map(session => ({
            ...session,
            status: 'consumed',
            consumedAt: NOW - 1,
        }))
        mocks.getAuthorized.mockResolvedValue(replayed)

        await expect(new ProviderVerificationCoordinator().complete({
            stateToken: stateToken(),
            resultToken: RESULT_TOKEN,
            userId: 'user-1',
            requester: { userId: 'user-1' } as any,
        })).rejects.toThrow('PROVIDER_VERIFICATION_SESSION_REPLAYED')
        expect(mocks.dispatch).not.toHaveBeenCalled()
    })

    it('surfaces a bounded BytePlus rejection and leaves the session and Asset untouched', async () => {
        mocks.getAuthorized.mockResolvedValue(request())
        mocks.dispatch.mockResolvedValue({
            operation: 'provider-verification-exchange',
            value: {
                status: 'failed',
                detail: 'InvalidParameter',
            },
        })

        const coordinator = new ProviderVerificationCoordinator()
        const callback = {
            stateToken: stateToken(),
            resultToken: RESULT_TOKEN,
            userId: 'user-1',
            requester: { userId: 'user-1' } as any,
        }
        await expect(coordinator.complete(callback)).rejects.toThrow('BYTEPLUS_IDENTITY_VERIFICATION_EXCHANGE_FAILED:InvalidParameter')

        mocks.dispatch.mockResolvedValue({
            operation: 'provider-verification-exchange',
            value: {
                status: 'failed',
                detail: 'not an allowed provider code',
            },
        })
        await expect(coordinator.complete(callback)).rejects.toThrow('PROVIDER_VERIFICATION_RUNNER_RESULT_INVALID')
        expect(mocks.transition).not.toHaveBeenCalled()
        expect(mocks.addProviderVerification).not.toHaveBeenCalled()
    })

    it('checks the current Asset revision before exchanging the callback and before accepting the runner result', async () => {
        mocks.getAuthorized.mockResolvedValue(request())
        mocks.getAsset.mockResolvedValueOnce({ revision: 4 })
        const callback = {
            stateToken: stateToken(),
            resultToken: RESULT_TOKEN,
            userId: 'user-1',
            requester: { userId: 'user-1' } as any,
        }
        const coordinator = new ProviderVerificationCoordinator()

        await expect(coordinator.complete(callback)).rejects.toThrow('REVISION_CONFLICT')
        expect(mocks.dispatch).not.toHaveBeenCalled()

        mocks.dispatch.mockImplementationOnce(async () => {
            mocks.getAsset.mockResolvedValueOnce({ revision: 4 })

            return {
                operation: 'provider-verification-exchange',
                value: {
                    status: 'completed',
                    subjectHandle: 'cannot-persist-this',
                },
            }
        })
        await expect(coordinator.complete(callback)).rejects.toThrow('REVISION_CONFLICT')
        expect(mocks.dispatch).toHaveBeenCalledOnce()
        expect(mocks.addProviderVerification).not.toHaveBeenCalled()
    })
})
