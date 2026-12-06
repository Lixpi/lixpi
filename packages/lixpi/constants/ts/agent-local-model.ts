// Public runner model metadata. Endpoint addresses and credentials stay in the
// runner's private configuration and never enter a conversation or inventory.
export type AgentLocalModelDescriptor = {
    modelId: string
    title: string
    route: string
    revision: string
    contextWindow: number
    maxCompletionTokens: number
    supportsImages: boolean
}

export const localAgentModelId = (
    runnerId: string,
    profileId: string,
): string => `local:${encodeURIComponent(runnerId)}/${encodeURIComponent(profileId)}`

export const isAgentLocalModelDescriptor = (value: unknown): value is AgentLocalModelDescriptor => {
    if (
        !value
        || typeof value !== 'object'
    )
        return false

    const data = value as Partial<AgentLocalModelDescriptor>

    return (
        typeof data.modelId === 'string'
            && data.modelId.startsWith('local:')
            && data.modelId.length <= 512
            && typeof data.title === 'string'
            && data.title.trim().length > 0
            && data.title.length <= 100
            && typeof data.revision === 'string'
            && /^[a-f0-9]{64}$/u.test(data.revision)
            && data.route === `local-${data.revision.slice(0, 48)}`
            && Number.isSafeInteger(data.contextWindow)
            && data.contextWindow! > 0
            && Number.isSafeInteger(data.maxCompletionTokens)
            && data.maxCompletionTokens! > 0
            && data.maxCompletionTokens! < data.contextWindow!
            && typeof data.supportsImages === 'boolean'
    )
}
