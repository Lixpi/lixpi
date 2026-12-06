import { bedrockInference } from './bedrock-inference.ts'
import { AgentBedrockModel } from './bedrock-model.ts'
import { AuthorizedModelCall } from './model-invoker.ts'
import {
    isAnthropicBedrockModelId,
    type AgentGraphCall,
    type AgentGraphCallback,
    type RunnerInferenceRoute,
} from './wire.ts'

const preparedPromptTool = {
    name: 'prepared_image_prompt',
    description: 'Return the complete image-generation prompt.',
    input_schema: {
        type: 'object' as const,
        additionalProperties: false,
        required: ['prompt'],
        properties: {
            prompt: {
                type: 'string',
                minLength: 1,
                maxLength: 10000,
            },
        },
    },
}

export const createPipelinePromptInferenceRoutes = (): Map<string, RunnerInferenceRoute> => {
    if (!bedrockInference.isEnabledFor('anthropic'))
        return new Map()

    return new Map([['bedrock-pipeline-prompt', async (
        request,
        call,
        signal,
    ) => {
        if (request.operation !== 'pipeline-prompt')
            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

        const {
            model,
            messages,
            resolvedModelId,
        } = request.input

        if (
            model.route !== 'bedrock'
            || !isAnthropicBedrockModelId(resolvedModelId)
        )
            throw new Error('PIPELINE_REASONING_ROUTE_UNAVAILABLE')

        const receipt: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            switch (callback.operation) {
                case 'model-begin':
                case 'model-observe':
                case 'model-complete':
                case 'model-fail':
                    return await call<T>({
                        operation: 'inference-model-receipt',
                        callback,
                    })
                default:
                    throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')
            }
        }
        const authorized = new AuthorizedModelCall(receipt)
        const adapter = new AgentBedrockModel({
            profile: model.profile,
            maxTokens: model.maxTokens,
            reasoningEffort: model.reasoningEffort,
            resolveModelId: async () => resolvedModelId,
            calls: { execute: async input => await authorized.execute(input) },
        })
        const result = await adapter.bindTools([preparedPromptTool], { tool_choice: 'auto' }).invoke(
            messages,
            {
                signal,
                emitText: false,
            },
        )
        const prompt = result.tool_calls?.length === 1
            && result.tool_calls[0].name === preparedPromptTool.name
            ? result.tool_calls[0].args.prompt
            : undefined

        if (
            typeof prompt !== 'string'
            || !prompt.trim()
            || prompt.length > 10000
        )
            return {
                operation: 'pipeline-prompt',
                value: { status: 'invalid-output' },
            }

        return {
            operation: 'pipeline-prompt',
            value: {
                status: 'completed',
                prompt,
            },
        }
    }]])
}
