import { describe, expect, it, vi } from 'vitest'
import { type default as NatsService } from '@lixpi/nats-service'
import { MEDIA_TRANSFER_MAX_BYTES } from '@lixpi/agent-runtime/media/publishing'
import { MediaPublishingAuthority } from './media-publishing-authority.ts'

const complete = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('./graph/video-publisher.ts', () => ({ VideoPublisher: class { complete = complete } }))
const outputId = '046d12aa-f8c1-4a75-bb24-4893e5225bd8'
const fixture = async () => {
    const assertCurrent = vi.fn(async () => {})
    const authority = new MediaPublishingAuthority({} as NatsService, {
        organizationId: 'organization',
        workspaceId: 'workspace',
        conversationAssetId: 'conversation',
        assertRun: () => {},
        assertLineage: () => {},
        assertRequest: () => {},
        assertAsset: () => {},
        assertCurrent,
    })
    await authority.apply({
        operation: 'media-output-open',
        outputId,
        kind: 'video',
        provider: 'Google',
    })

    return {
        authority,
        assertCurrent,
    }
}
const output = {
    durationSeconds: 1,
    aspectRatio: '16:9',
    hasAudio: false,
    responseId: 'response',
    revisedPrompt: 'prompt',
    videoModelId: 'video-model',
}

describe('scoped video byte transfer', () => {
    it('joins ordered chunks only after all declared bytes arrive and checks current output authority', async () => {
        const {
            authority,
            assertCurrent,
        } = await fixture()
        await authority.apply({
            operation: 'media-video-transfer-open',
            outputId,
            lengths: {
                video: 4,
                poster: null,
            },
        })
        await authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 0,
            data: Buffer.from('ab').toString('base64'),
        })
        await expect(authority.apply({
            operation: 'media-video-complete',
            outputId,
            output,
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
        await authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 2,
            data: Buffer.from('cd').toString('base64'),
        })
        await authority.apply({
            operation: 'media-video-complete',
            outputId,
            output,
        })
        expect(assertCurrent).toHaveBeenCalledOnce()
        expect(complete).toHaveBeenLastCalledWith({
            ...output,
            videoBuffer: Buffer.from('abcd'),
            posterBuffer: null,
            frameBuffer: null,
        })
    })

    it('rejects unknown outputs, excess declared bytes, overlapping chunks and malformed base64', async () => {
        const { authority } = await fixture()
        await expect(authority.apply({
            operation: 'media-video-transfer-open',
            outputId: 'foreign',
            lengths: {
                video: 1,
                poster: null,
            },
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
        await expect(authority.apply({
            operation: 'media-video-transfer-open',
            outputId,
            lengths: {
                video: MEDIA_TRANSFER_MAX_BYTES,
                poster: 1,
            },
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
        await authority.apply({
            operation: 'media-video-transfer-open',
            outputId,
            lengths: {
                video: 2,
                poster: null,
            },
        })
        await authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 0,
            data: 'YQ==',
        })
        await expect(authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 0,
            data: 'Yg==',
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
        await expect(authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 1,
            data: 'Yg==garbage',
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
    })

    it('drops unfinished bytes on cleanup and denies a late completion', async () => {
        const { authority } = await fixture()
        await authority.apply({
            operation: 'media-video-transfer-open',
            outputId,
            lengths: {
                video: 1,
                poster: null,
            },
        })
        await authority.apply({
            operation: 'media-video-transfer-chunk',
            outputId,
            part: 'video',
            offset: 0,
            data: 'YQ==',
        })
        await authority.cleanup()
        await expect(authority.apply({
            operation: 'media-video-complete',
            outputId,
            output,
        })).rejects.toThrow('MEDIA_WORKFLOW_PUBLICATION_DENIED')
    })
})
