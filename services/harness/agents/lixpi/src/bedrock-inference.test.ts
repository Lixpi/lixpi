import {
    afterEach,
    beforeEach,
    expect,
    it,
    vi,
} from 'vitest'

const send = vi.hoisted(() => vi.fn())

vi.mock('@aws-sdk/client-bedrock', async importOriginal => ({
    ...(await importOriginal<typeof import('@aws-sdk/client-bedrock')>()),
    BedrockClient: class {
        send = send
    },
}))

const modelSummary = (modelId: string) => ({
    modelId,
    inferenceTypesSupported: ['ON_DEMAND'],
})

beforeEach(() => {
    vi.resetModules()
    send.mockReset()
    vi.stubEnv('AWS_REGION', 'us-west-2')
})
afterEach(() => vi.unstubAllEnvs())

it('does not abort shared model and catalog discovery while other callers are waiting', async () => {
    const { bedrockInference } = await import('./bedrock-inference.ts')
    const response = Promise.withResolvers<{
        modelSummaries: ReturnType<typeof modelSummary>[]
    }>()
    send.mockReturnValueOnce(response.promise)

    const cancelled = new AbortController()
    const abandoned = bedrockInference.resolveModelId('anthropic', 'claude-first', cancelled.signal)
    const sameModel = bedrockInference.resolveModelId('anthropic', 'claude-first')
    const otherModel = bedrockInference.resolveModelId('anthropic', 'claude-other')
    expect(send).toHaveBeenCalledOnce()
    const sdkSignal = send.mock.calls[0]?.[1]?.abortSignal as AbortSignal

    cancelled.abort(new Error('Cancelled'))
    await expect(abandoned).rejects.toThrow('Cancelled')
    expect(sdkSignal.aborted).toBe(false)
    response.resolve({ modelSummaries: [
        modelSummary('anthropic.claude-first'),
        modelSummary('anthropic.claude-other'),
    ] })

    await expect(sameModel).resolves.toBe('anthropic.claude-first')
    await expect(otherModel).resolves.toBe('anthropic.claude-other')
    await expect(bedrockInference.resolveModelId('anthropic', 'claude-first')).resolves.toBe('anthropic.claude-first')
    expect(send).toHaveBeenCalledOnce()
})

it('aborts discovery when its last caller leaves and allows a new lookup', async () => {
    const { bedrockInference } = await import('./bedrock-inference.ts')
    send.mockImplementationOnce(async (_command, { abortSignal }: { abortSignal: AbortSignal }) =>
        await new Promise((_resolve, reject) => void abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })),
    ).mockResolvedValueOnce({
        modelSummaries: [modelSummary('anthropic.claude-first')],
    })

    const cancelled = new AbortController()
    const abandoned = bedrockInference.resolveModelId('anthropic', 'claude-first', cancelled.signal)
    const sdkSignal = send.mock.calls[0]?.[1]?.abortSignal as AbortSignal
    cancelled.abort(new Error('Cancelled'))

    await expect(abandoned).rejects.toThrow('Cancelled')
    expect(sdkSignal.aborted).toBe(true)
    await expect(bedrockInference.resolveModelId('anthropic', 'claude-first')).resolves.toBe('anthropic.claude-first')
    expect(send).toHaveBeenCalledTimes(2)
})
