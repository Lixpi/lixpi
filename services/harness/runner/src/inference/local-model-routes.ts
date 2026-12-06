import { createHash } from 'node:crypto'
import {
    localAgentModelId,
    type AgentLocalModelDescriptor,
} from '@lixpi/constants'
import {
    AuthorizedModelCall,
    type AgentModelRoute,
} from '@lixpi/agent-runtime/model-invoker'
import {
    LocalChatClient,
    type LocalChatEndpoint,
} from './local-chat-client.ts'
import { LocalChatModel } from './local-chat-model.ts'

export type LocalAgentModelConfig = LocalChatEndpoint & {
    id: string
    title: string
    supportsImages: boolean
}

export const createLocalModelRoutes = (
    runnerId: string,
    configurations: readonly LocalAgentModelConfig[] = [],
): {
    routes: Map<string, AgentModelRoute>
    models: AgentLocalModelDescriptor[]
} => {
    if (
        !Array.isArray(configurations)
        || configurations.length > 16
    )
        throw new Error('LOCAL_MODEL_CONFIGURATION_INVALID')

    const routes = new Map<string, AgentModelRoute>()
    const models: AgentLocalModelDescriptor[] = []
    const ids = new Set<string>()

    for (const configuration of configurations) {
        if (
            !configuration
            || typeof configuration.id !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(configuration.id)
            || ids.has(configuration.id)
            || typeof configuration.title !== 'string'
            || !configuration.title.trim()
            || configuration.title.length > 100
            || typeof configuration.supportsImages !== 'boolean'
        )
            throw new Error('LOCAL_MODEL_CONFIGURATION_INVALID')

        // Constructing the client validates all private endpoint settings.
        new LocalChatClient(configuration)
        ids.add(configuration.id)
        const modelId = localAgentModelId(runnerId, configuration.id)
        const revision = createHash('sha256').update(
            JSON.stringify({
                modelId,
                baseUrl: configuration.baseUrl,
                model: configuration.model,
                contextWindow: configuration.contextWindow,
                maxCompletionTokens: configuration.maxCompletionTokens,
                supportsImages: configuration.supportsImages,
            }),
        ).digest('hex')
        const route = `local-${revision.slice(0, 48)}`
        models.push({
            modelId,
            title: configuration.title,
            route,
            revision,
            contextWindow: configuration.contextWindow,
            maxCompletionTokens: configuration.maxCompletionTokens,
            supportsImages: configuration.supportsImages,
        })
        routes.set(
            route,
            {
                open: ({
                    model,
                    call,
                    signal,
                }) => {
                    if (
                        model.route !== route
                        || model.profile.modelVersion !== modelId
                        || model.profile.contextWindow !== configuration.contextWindow
                        || model.profile.maxCompletionSize !== configuration.maxCompletionTokens
                        || model.reasoningEffort !== undefined
                        || model.reasoningMode !== undefined
                        || model.reasoningVerbosity !== undefined
                    )
                        throw new Error('LOCAL_MODEL_CONFIGURATION_CHANGED')

                    return async invocation => {
                        const authorized = new AuthorizedModelCall(call)
                        const native = new LocalChatModel({
                            modelId,
                            endpoint: configuration,
                            maxTokens: model.maxTokens,
                            supportsImages: configuration.supportsImages,
                            calls: authorized,
                            onTextDelta: async text => await authorized.text(text),
                        })

                        return await native.bindTools(
                            invocation.tools,
                            {
                                tool_choice: invocation.toolChoice,
                                emitText: invocation.emitText,
                            },
                        ).invoke(invocation.messages, { signal })
                    }
                },
            },
        )
    }

    return {
        routes,
        models,
    }
}
