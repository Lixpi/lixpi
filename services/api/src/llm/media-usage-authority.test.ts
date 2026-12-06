import { describe, expect, it, vi } from 'vitest'
import { type ProviderUsageClient, type ProviderUsageRecordRequest } from '@lixpi/usage-reporter'
import { MediaUsageAuthority } from './media-usage-authority.ts'

const workflowId = '0b9d58c8-032d-4eaa-80dc-8cc812281bc1'
const identity = {
    orgId: 'organization',
    userId: 'owner',
    workspaceId: 'workspace',
}
const request = {
    ...identity,
    workflowId,
    model: 'model-v1',
    modality: 'tokens' as const,
    estimatedUnits: 10,
}
const record: ProviderUsageRecordRequest = {
    ...request,
    authorizationId: 'reservation',
    providerRequestId: 'response-1',
    workflowSeq: 1,
    measuringUnit: 'tokens',
    occurredAt: '2026-12-02T12:00:00Z',
    usage: {
        promptTokens: 3,
        completionTokens: 2,
    },
}
const fixture = (allowImage = true) => {
    const client = {
        enabled: true,
        authorizeRequest: vi.fn(async () => ({
            authorized: true,
            authorizationId: 'reservation',
        })),
        recordUsage: vi.fn(async () => undefined),
        completeRequest: vi.fn(async () => undefined),
    }
    const authority = new MediaUsageAuthority(client as unknown as ProviderUsageClient, identity, (model, modality) => model === 'model-v1' && (allowImage || modality === 'tokens'))

    return {
        client,
        authority,
    }
}

describe('media usage authority', () => {
    it('records image usage alongside tokens only for an approved image model', async () => {
        const imageRecord: ProviderUsageRecordRequest = {
            ...record,
            providerRequestId: 'image-response-1',
            modality: 'image',
            measuringUnit: 'images',
            usage: { imageCount: 1 },
        }

        for (const allowImage of [true, false]) {
            const {
                authority,
                client,
            } = fixture(allowImage)
            await authority.authorize(request)
            authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')
            await authority.record(record)

            if (allowImage) {
                await expect(authority.record(imageRecord)).resolves.toEqual({ recorded: true })
                expect(client.recordUsage).toHaveBeenCalledTimes(2)
            } else {
                await expect(authority.record(imageRecord)).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')
                expect(client.recordUsage).toHaveBeenCalledTimes(1)
            }
        }
    })

    it('binds billing identity and accepts durable outbox delivery without a remote ACK', async () => {
        const {
            authority,
            client,
        } = fixture()
        await authority.authorize({
            ...request,
            orgId: 'forged',
            userId: 'forged',
        })
        authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')
        await expect(authority.record(record)).resolves.toEqual({ recorded: true })
        await expect(authority.complete({
            ...identity,
            workflowId,
            authorizationId: 'reservation',
            providerRequestIds: ['response-1'],
        })).resolves.toEqual({ completed: true })
        expect(client.authorizeRequest).toHaveBeenCalledWith(request)
        expect(client.completeRequest).toHaveBeenCalledTimes(1)
    })

    it('retries failed durable recording without double recording or changing the measurement', async () => {
        const {
            authority,
            client,
        } = fixture()
        await authority.authorize(request)
        authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')
        client.recordUsage.mockRejectedValueOnce(new Error('outbox unavailable'))
        await expect(authority.record(record)).rejects.toThrow('MODEL_INFERENCE_SETTLEMENT_RETRY')
        await authority.record(record)
        await authority.record(record)
        expect(client.recordUsage).toHaveBeenCalledTimes(2)
        await expect(authority.record({
            ...record,
            usage: { promptTokens: 99 },
        })).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_CONFLICT')
    })

    it('does not release a submitted request whose outcome remains unknown', async () => {
        const {
            authority,
            client,
        } = fixture()
        await authority.authorize(request)
        authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')
        await authority.releaseUnused()
        expect(client.completeRequest).not.toHaveBeenCalled()
        await expect(authority.complete({
            ...identity,
            workflowId,
            authorizationId: 'reservation',
            providerRequestIds: [],
        })).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')
    })

    it('rejects unauthorized models and ungranted submissions', async () => {
        const { authority } = fixture()
        await expect(authority.authorize({
            ...request,
            model: 'other-model',
        })).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')
        expect(() => authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')).toThrow('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')
        await expect(authority.record(record)).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')
    })

    it('releases an unused authorization that arrives during shutdown', async () => {
        const {
            authority,
            client,
        } = fixture()
        let approve!: (value: {
            authorized: boolean
            authorizationId: string
        }) => void
        client.authorizeRequest.mockImplementationOnce(async () => await new Promise(resolve => void (approve = resolve)))
        const authorizing = authority.authorize(request)
        const stopping = authority.releaseUnused()
        approve({
            authorized: true,
            authorizationId: 'reservation',
        })
        await authorizing
        await stopping
        expect(client.completeRequest).toHaveBeenCalledWith(expect.objectContaining({
            authorizationId: 'reservation',
            providerRequestIds: [],
        }))
        expect(() => authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')).toThrow('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')
    })

    it('pins a concurrent measurement before awaiting durable recording', async () => {
        const {
            authority,
            client,
        } = fixture()
        await authority.authorize(request)
        authority.submitted(workflowId, 'model-v1', 'tokens', 'reservation')
        let persisted!: () => void
        client.recordUsage.mockImplementationOnce(async () => await new Promise(resolve => void (persisted = () => resolve(undefined))))
        const recording = authority.record(record)
        const duplicate = authority.record(record)
        await expect(authority.record({
            ...record,
            workflowSeq: 2,
        })).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_CONFLICT')
        persisted()
        await Promise.all([recording, duplicate])
        expect(client.recordUsage).toHaveBeenCalledTimes(1)
        await expect(authority.record({
            ...record,
            providerRequestId: 'response-2',
            usage: { promptTokens: 'forged' as unknown as number },
        })).rejects.toThrow('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')
    })
})
