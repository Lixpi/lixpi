import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

const debugTools = vi.hoisted(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    err: vi.fn(),
}))

vi.mock('@lixpi/debug-tools', () => debugTools)

import { BytePlusProvider } from '@lixpi/agent-runtime/media/providers/byteplus-provider'
import {
    providerTestApplication,
    providerTestDeps,
} from './provider-test-deps.ts'

const byteplusMocks = vi.hoisted(() => ({
    createVideoGenerationTask: vi.fn(),
    pollVideoGenerationTask: vi.fn(),
    downloadLastFrame: vi.fn(),
    downloadVideo: vi.fn(),
}))

const resolveInheritedGenerationSeed = vi.fn(async () => undefined)

vi.mock('@lixpi/agent-runtime/media/providers/byteplus-video-types', async () => {
    const actual = await vi.importActual<typeof import('@lixpi/agent-runtime/media/providers/byteplus-video-types')>('@lixpi/agent-runtime/media/providers/byteplus-video-types')

    return {
        ...actual,
        createVideoGenerationTask: byteplusMocks.createVideoGenerationTask,
        pollVideoGenerationTask: byteplusMocks.pollVideoGenerationTask,
        downloadLastFrame: byteplusMocks.downloadLastFrame,
        downloadVideo: byteplusMocks.downloadVideo,
    }
})

const makeDeps = () => providerTestDeps('BytePlus', providerTestApplication(async callback => {
    if (callback.operation === 'media-byteplus-subjects')
        return {
            assetUris: [],
            missingAssetIds: [],
        } as never

    if (callback.operation === 'media-seed')
        return await resolveInheritedGenerationSeed() as never

    if (callback.operation === 'media-submitted')
        return undefined as never

    throw new Error(`Unexpected BytePlus test callback ${callback.operation}`)
}))

const setProviderPublishers = (provider: BytePlusProvider) => {
    const pending = vi.fn()
    const generating = vi.fn()
    const complete = vi.fn(async () => undefined)
    const error = vi.fn()
    ;(provider as any).videoPublisher = {
        pending,
        generating,
        complete,
        error,
    }
    ;(provider as any).abortController = new AbortController()

    return {
        pending,
        generating,
        complete,
        error,
    }
}

const makeState = (overrides: Record<string, any> = {}) => ({
    workspaceId: 'ws-1',
    aiChatThreadId: 'thread-1',
    modelVersion: 'dreamina-seedance-2-0-260128',
    messages: [{
        role: 'user',
        content: 'A cat riding a motorcycle through a city at night.',
    }],
    enableVideoGeneration: true,
    videoResolution: '1080p',
    videoAspectRatio: '16:9',
    videoDurationSeconds: 6,
    ...overrides,
})

describe('BytePlusProvider', () => {
    const prevByteplus = process.env.BYTEPLUS_ARK_API_KEY
    const prevArk = process.env.ARK_API_KEY

    beforeEach(() => {
        delete process.env.BYTEPLUS_ARK_API_KEY
        delete process.env.ARK_API_KEY
        byteplusMocks.createVideoGenerationTask.mockReset()
        byteplusMocks.pollVideoGenerationTask.mockReset()
        byteplusMocks.downloadLastFrame.mockReset()
        byteplusMocks.downloadVideo.mockReset()
        resolveInheritedGenerationSeed.mockClear()
    })

    afterEach(() => {
        if (prevByteplus === undefined)
            delete process.env.BYTEPLUS_ARK_API_KEY
        else
            process.env.BYTEPLUS_ARK_API_KEY = prevByteplus

        if (prevArk === undefined)
            delete process.env.ARK_API_KEY
        else
            process.env.ARK_API_KEY = prevArk
    })

    it('constructs with BYTEPLUS_ARK_API_KEY and reports providerName BytePlus', () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws:thread:video', makeDeps())
        expect(provider.providerName).toBe('BytePlus')
    })

    it('falls back to ARK_API_KEY', () => {
        process.env.ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws:thread:video', makeDeps())
        expect(provider.providerName).toBe('BytePlus')
    })

    it('throws a clear error when no API key is configured', () => void expect(() => new BytePlusProvider('ws:thread:video', makeDeps())).toThrow(/ARK_API_KEY/))

    it('streams Seedance video lifecycle through pending/generating and completes with usage metadata', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)
        const mp4Buffer = Buffer.from('video-bytes')

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({ id: 'seedance-task-1' })
        byteplusMocks.pollVideoGenerationTask.mockResolvedValueOnce({
            id: 'seedance-task-1',
            status: 'succeeded',
            content: { video_url: 'https://byteplus.local/video.mp4' },
            usage: {
                completion_tokens: 111,
                total_tokens: 222,
            },
            duration: 6,
            resolution: '1080p',
            ratio: '16:9',
            seed: 4242,
        })
        byteplusMocks.downloadVideo.mockResolvedValueOnce(mp4Buffer)

        const result = await (provider as any).streamImpl(makeState({
            videoGenerationConfig: {
                cameraFixed: 'true',
                watermark: 'true',
                returnLastFrame: 'true',
                serviceTier: 'default',
                priority: '21',
            },
        }))

        expect(publisherState.pending).toHaveBeenCalledTimes(1)
        expect(publisherState.generating).toHaveBeenCalledTimes(0)
        expect(publisherState.complete).toHaveBeenCalledTimes(1)
        expect(publisherState.error).not.toHaveBeenCalled()
        const completeArgs = publisherState.complete.mock.calls[0]?.[0]
        expect(completeArgs).toMatchObject({
            durationSeconds: 6,
            aspectRatio: '16:9',
            hasAudio: true,
            responseId: 'seedance-task-1',
            revisedPrompt: 'A cat riding a motorcycle through a city at night.',
            videoModelId: 'dreamina-seedance-2-0-260128',
            generationSeed: 4242,
        })
        expect(completeArgs).toMatchObject({
            videoBuffer: mp4Buffer,
            posterBuffer: null,
            frameBuffer: null,
        })
        const submittedPayload = byteplusMocks.createVideoGenerationTask.mock.calls[0]?.[1]
        expect(submittedPayload).toMatchObject({
            duration: 6,
            resolution: '1080p',
            ratio: '16:9',
            generate_audio: true,
            watermark: true,
            return_last_frame: true,
        })
        expect(submittedPayload).not.toHaveProperty('camera_fixed')
        expect(submittedPayload).not.toHaveProperty('seed')
        expect(resolveInheritedGenerationSeed).not.toHaveBeenCalled()
        expect(submittedPayload).not.toHaveProperty('service_tier')
        expect(submittedPayload).not.toHaveProperty('priority')
        expect(result).toEqual(expect.objectContaining({
            generatedVideos: ['seedance-complete'],
            aiVendorRequestId: 'byteplus-seedance-task-1',
            videoUsage: {
                durationSeconds: 6,
                resolution: '1080p',
                aspectRatio: '16:9',
                completionTokens: 111,
                totalTokens: 222,
                responseId: 'seedance-task-1',
            },
        }))
    })

    it('sends approved Seedance 2.5 controls and persists the returned last frame and MOV container', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)
        const lastFrame = Buffer.from('last-frame-png')

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({ id: 'seedance-25-task' })
        byteplusMocks.pollVideoGenerationTask.mockResolvedValueOnce({
            id: 'seedance-25-task',
            status: 'succeeded',
            content: {
                video_url: 'https://byteplus.local/video.mov',
                last_frame_url: 'https://byteplus.local/last-frame.png',
            },
            output_format: 'mov',
            duration: 12,
            resolution: '1080p',
            ratio: 'adaptive',
        })
        byteplusMocks.downloadVideo.mockResolvedValueOnce(Buffer.from('video-bytes'))
        byteplusMocks.downloadLastFrame.mockResolvedValueOnce(lastFrame)

        await (provider as any).streamImpl(makeState({
            modelVersion: 'dreamina-seedance-2-5-260628',
            videoFirstFrameImage: 'data:image/png;base64,Zmlyc3Q=',
            videoGenerationConfig: {
                generateAudio: 'false',
                outputFormat: 'mov',
                returnLastFrame: 'true',
            },
        }))

        const submittedPayload = byteplusMocks.createVideoGenerationTask.mock.calls[0]?.[1]
        expect(submittedPayload).toMatchObject({
            model: 'dreamina-seedance-2-5-260628',
            ratio: 'adaptive',
            generate_audio: false,
            output_format: 'mov',
            return_last_frame: true,
        })
        expect(byteplusMocks.downloadLastFrame).toHaveBeenCalledWith(
            'https://byteplus.local/last-frame.png',
            expect.any(AbortSignal),
        )
        expect(publisherState.complete).toHaveBeenCalledWith(expect.objectContaining({
            frameBuffer: lastFrame,
            hasAudio: false,
            containerFormat: 'mov',
        }))
    })

    it('rejects non-Seedance model routes so mis-routed requests stay visible', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        setProviderPublishers(provider)
        const state = makeState({
            modelVersion: 'gpt-like-video',
            enableVideoGeneration: true,
        })

        await expect((provider as any).streamImpl(state)).rejects.toThrow(
            'BytePlus provider supports Seedance video generation only',
        )
        expect(byteplusMocks.createVideoGenerationTask).not.toHaveBeenCalled()
    })

    it('errors when Seedance returns no task id and reports it through the video publisher', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({})

        await expect((provider as any).streamImpl(makeState())).rejects.toThrow('ModelArk did not return a task id')
        expect(publisherState.error).toHaveBeenCalledWith('ModelArk did not return a task id')
        expect(publisherState.complete).not.toHaveBeenCalled()
        expect(publisherState.pending).not.toHaveBeenCalled()
        expect(byteplusMocks.pollVideoGenerationTask).not.toHaveBeenCalled()
    })

    it('records Seedance failures on the video publisher and rethrows to the caller', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({ id: 'seedance-task-2' })
        byteplusMocks.pollVideoGenerationTask.mockResolvedValueOnce({
            id: 'seedance-task-2',
            status: 'failed',
            error: { message: 'GPU quota exceeded' },
            content: {},
        })

        await expect((provider as any).streamImpl(makeState())).rejects.toThrow(
            'Seedance task seedance-task-2 failed: GPU quota exceeded',
        )
        expect(publisherState.error).toHaveBeenCalledWith('Seedance task seedance-task-2 failed: GPU quota exceeded')
        expect(publisherState.complete).not.toHaveBeenCalled()
        expect(publisherState.pending).toHaveBeenCalledTimes(1)
        expect(byteplusMocks.downloadVideo).not.toHaveBeenCalled()
    })

    it('throws clearly when the user prompt is missing and never submits a Seedance task', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        setProviderPublishers(provider)

        await expect((provider as any).streamImpl(makeState({
            messages: [{
                role: 'user',
                content: { message: 'not a string' },
            }],
        }))).rejects.toThrow('Seedance: missing prompt in user message')
        expect(byteplusMocks.createVideoGenerationTask).not.toHaveBeenCalled()
    })

    it('errors when the Seedance task returns success without a usable video_url', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({ id: 'seedance-task-3' })
        byteplusMocks.pollVideoGenerationTask.mockResolvedValueOnce({
            id: 'seedance-task-3',
            status: 'succeeded',
            content: {},
            usage: {
                completion_tokens: 77,
                total_tokens: 155,
            },
            duration: 6,
            resolution: '1080p',
            ratio: '16:9',
        })

        await expect((provider as any).streamImpl(makeState())).rejects.toThrow(
            'Seedance task succeeded but returned no video_url',
        )
        expect(publisherState.error).toHaveBeenCalledWith('Seedance task succeeded but returned no video_url')
        expect(publisherState.complete).not.toHaveBeenCalled()
    })

    it('errors when Seedance video download is empty', async () => {
        process.env.BYTEPLUS_ARK_API_KEY = 'test-key'
        const provider = new BytePlusProvider('ws-1:thread-1:video', makeDeps())
        const publisherState = setProviderPublishers(provider)

        byteplusMocks.createVideoGenerationTask.mockResolvedValueOnce({ id: 'seedance-task-4' })
        byteplusMocks.pollVideoGenerationTask.mockResolvedValueOnce({
            id: 'seedance-task-4',
            status: 'succeeded',
            content: { video_url: 'https://byteplus.local/video.mp4' },
            usage: {
                completion_tokens: 77,
                total_tokens: 155,
            },
            duration: 6,
            resolution: '1080p',
            ratio: '16:9',
        })
        byteplusMocks.downloadVideo.mockResolvedValueOnce(Buffer.alloc(0))

        await expect((provider as any).streamImpl(makeState())).rejects.toThrow(
            'Seedance: empty video bytes after download',
        )
        expect(publisherState.error).toHaveBeenCalledWith('Seedance: empty video bytes after download')
        expect(debugTools.err).toHaveBeenCalledWith(
            '[BytePlus:ws-1:thread-1:video] Seedance failed: Seedance: empty video bytes after download',
        )
    })
})
